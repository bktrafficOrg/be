import { Inject, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { NodeEntity } from '../../topology/entities/node.entity.js';
import { MongoRegistrationRepository } from '../../topology/storage/mongo-registration.repository.js';
import { AgentService } from '../agents/agent.service.js';
import {
  storedUserRoles,
  UserEntity,
  UserStatus,
} from '../identity/entities/user.entity.js';
import {
  SubscriptionEntity,
  SubscriptionPlan,
  SubscriptionStatus,
} from '../subscriptions/entities/subscription.entity.js';

export interface UserStatistics {
  totalUsers: number;
  freeUsers: number;
  plusUsers: number;
}

@Injectable()
export class AdminStatisticsService {
  constructor(
    @InjectModel(UserEntity.name) private readonly users: Model<UserEntity>,
    @InjectModel(SubscriptionEntity.name)
    private readonly subscriptions: Model<SubscriptionEntity>,
    @InjectModel(NodeEntity.name) private readonly nodes: Model<NodeEntity>,
    @Inject(MongoRegistrationRepository)
    private readonly graph: MongoRegistrationRepository,
    @Inject(AgentService) private readonly agents: AgentService,
  ) {}

  userOverview() {
    return this.graph.transact(async (session) => {
      const activePlanCount = (plan: SubscriptionPlan) => ({
        $sum: {
          $cond: [
            {
              $and: [
                { $eq: ['$status', UserStatus.ACTIVE] },
                { $eq: [{ $first: '$subscription.plan' }, plan] },
              ],
            },
            1,
            0,
          ],
        },
      });
      const [result] = await this.users
        .aggregate<UserStatistics>([
          { $match: { role: { $in: storedUserRoles } } },
          {
            $lookup: {
              from: this.subscriptions.collection.name,
              localField: '_id',
              foreignField: 'userId',
              pipeline: [
                {
                  $match: {
                    status: SubscriptionStatus.ACTIVE,
                    $or: [
                      { expiresAt: null },
                      { expiresAt: { $gt: new Date() } },
                    ],
                  },
                },
                { $project: { _id: 0, plan: 1 } },
              ],
              as: 'subscription',
            },
          },
          {
            $group: {
              _id: null,
              totalUsers: { $sum: 1 },
              freeUsers: activePlanCount(SubscriptionPlan.FREE),
              plusUsers: activePlanCount(SubscriptionPlan.PLUS),
            },
          },
          { $project: { _id: 0 } },
        ])
        .session(session)
        .exec();
      return result ?? { totalUsers: 0, freeUsers: 0, plusUsers: 0 };
    });
  }

  topologyOverview() {
    return this.graph.transact(async (session) => {
      const health = await this.agents.countHealth(undefined, session);
      const totalAgents = Object.values(health).reduce(
        (sum, count) => sum + count,
        0,
      );
      const totalNodes = await this.nodes
        .countDocuments()
        .session(session)
        .exec();
      return {
        totalAgents,
        enabledAgents: totalAgents - health.INACTIVE - health.UNCONFIGURED,
        totalNodes,
        health,
      };
    });
  }
}
