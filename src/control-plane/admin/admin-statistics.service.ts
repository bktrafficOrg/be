import { Inject, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { NodeEntity } from '../../topology/entities/node.entity.js';
import { RegistrationRepository } from '../../topology/storage/registration.repository.js';
import { json } from '../../storage/postgres-document.js';
import { postgresFor } from '../../storage/postgres-storage.js';
import { AgentService } from '../agents/agent.service.js';
import {
  storedUserRoles,
  UserEntity,
  UserStatus,
} from '../identity/entities/user.entity.js';
import {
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
    @InjectModel(NodeEntity.name) private readonly nodes: Model<NodeEntity>,
    @Inject(RegistrationRepository)
    private readonly graph: RegistrationRepository,
    @Inject(AgentService) private readonly agents: AgentService,
  ) {}

  userOverview() {
    return this.graph.transact(async (session) => {
      const [result] = await postgresFor(this.users.db).query<UserStatistics>(`
        SELECT count(*)::int AS "totalUsers",
          (count(*) FILTER (WHERE u.document->'status' = $2::jsonb
            AND s.document->'plan' = $3::jsonb))::int AS "freeUsers",
          (count(*) FILTER (WHERE u.document->'status' = $2::jsonb
            AND s.document->'plan' = $4::jsonb))::int AS "plusUsers"
        FROM users u
        LEFT JOIN subscriptions s ON s.document->'userId' = u.document->'_id'
          AND s.document->'status' = $5::jsonb
          AND (s.document->>'expiresAt' IS NULL OR s.document->'expiresAt' > $6::jsonb)
        WHERE u.document->'role' = ANY($1::jsonb[])
      `, [
        storedUserRoles.map(json), json(UserStatus.ACTIVE), json(SubscriptionPlan.FREE),
        json(SubscriptionPlan.PLUS), json(SubscriptionStatus.ACTIVE), json(new Date()),
      ], session);
      return result;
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
