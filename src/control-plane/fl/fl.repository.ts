import { DEFAULT_SCHEMA_VERSION } from '../../common/schema-version.js';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import {
  Types,
  type ClientSession,
  type Connection,
  type Model,
} from 'mongoose';
import { AccessPolicy, type FlConfig } from './fl-config.js';
import {
  FlConfigAuditEntity,
  FlRoundHistoryEntity,
  FlServerEntity,
} from './fl.entities.js';

const pageSize = 50;

type FlTelemetry = Pick<
  FlServerEntity,
  | 'schemaVersion'
  | 'lastHeartbeat'
  | 'appliedConfigVersion'
  | 'currentRoundStatus'
  | 'currentRoundId'
  | 'currentModelVersion'
  | 'validClientsCount'
>;

@Injectable()
export class FlRepository implements OnModuleInit {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(FlServerEntity.name)
    private readonly servers: Model<FlServerEntity>,
    @InjectModel(FlRoundHistoryEntity.name)
    private readonly rounds: Model<FlRoundHistoryEntity>,
    @InjectModel(FlConfigAuditEntity.name)
    private readonly audits: Model<FlConfigAuditEntity>,
  ) {}

  async onModuleInit() {
    await Promise.all([
      this.servers.init(),
      this.rounds.init(),
      this.audits.init(),
    ]);
  }

  transact<T>(operation: (session: ClientSession) => Promise<T>) {
    return this.connection.transaction(operation);
  }

  listServers() {
    return this.servers
      .find()
      .select('-config')
      .sort({ name: 1, _id: 1 })
      .lean()
      .exec();
  }

  activeSchemaVersions(cutoff: Date) {
    return this.servers
      .find({ training_enabled: true, lastHeartbeat: { $gte: cutoff } })
      .select({ schemaVersion: 1, _id: 0 })
      .lean<Pick<FlServerEntity, 'schemaVersion'>[]>()
      .exec();
  }

  async createServer(
    server: Pick<
      FlServerEntity,
      '_id' | 'name' | 'apiKeyHash' | 'config' | 'admissionMode'
    >,
    session: ClientSession,
  ) {
    const saved = await new this.servers(server).save({ session });
    return saved.toObject();
  }

  findServer(serverId: string, session?: ClientSession) {
    return this.servers
      .findById(serverId)
      .session(session ?? null)
      .lean()
      .exec();
  }

  eligibleServers(agentId: string, schemaVersion: string) {
    return this.servers
      .find({
        grpcAddr: /\S/,
        $or: [
          { accessPolicy: AccessPolicy.ACCEPT_ALL },
          { accessPolicy: { $exists: false } },
          {
            accessPolicy: AccessPolicy.WHITELIST,
            whitelistedAgentIds: agentId,
          },
        ],
      })
      .select('_id name grpcAddr accessPolicy whitelistedAgentIds updatedAt schemaVersion')
      .sort({ _id: 1 })
      .lean()
      .exec()
      .then((servers) => servers.filter((server) =>
        (server.schemaVersion ?? DEFAULT_SCHEMA_VERSION) === schemaVersion));
  }

  updateConnection(
    serverId: string,
    settings: Pick<
      FlServerEntity,
      'grpcAddr' | 'accessPolicy' | 'whitelistedAgentIds'
    >,
    session: ClientSession,
  ) {
    // Heartbeats and training settings do not change the advertised connection.
    return this.servers
      .findByIdAndUpdate(
        serverId,
        { $set: settings, $currentDate: { updatedAt: true } },
        { session, returnDocument: 'after', runValidators: true },
      )
      .lean()
      .exec();
  }

  async deleteServer(serverId: string, session: ClientSession) {
    await this.servers.deleteOne({ _id: serverId }, { session });
  }

  async replaceServerKey(
    serverId: string,
    apiKeyHash: string,
    session: ClientSession,
  ) {
    const result = await this.servers.updateOne(
      { _id: serverId },
      { $set: { apiKeyHash } },
      { session },
    );
    return result.matchedCount === 1;
  }

  async exists(serverId: string) {
    return Boolean(await this.servers.exists({ _id: serverId }).exec());
  }

  findServerCredential(serverId: string) {
    return this.servers.findById(serverId).select('apiKeyHash').lean().exec();
  }

  async replaceConfig(
    serverId: string,
    configVersion: number,
    config: FlConfig,
    trainingEnabled: boolean,
    admissionMode: FlServerEntity['admissionMode'],
    session: ClientSession,
  ) {
    const result = await this.servers.updateOne(
      { _id: serverId, configVersion },
      {
        $set: { config, training_enabled: trainingEnabled, admissionMode },
        $inc: { configVersion: 1 },
      },
      { session, runValidators: true },
    );
    return result.matchedCount === 1;
  }

  async setGrant(
    serverId: string,
    agentId: string,
    granted: boolean,
    session: ClientSession,
  ) {
    await this.servers.updateOne(
      { _id: serverId },
      granted
        ? { $addToSet: { grantedAgentIds: agentId } }
        : { $pull: { grantedAgentIds: agentId } },
      { session },
    );
  }

  async saveHeartbeat(
    serverId: string,
    telemetry: FlTelemetry,
    session: ClientSession,
  ) {
    await this.servers.updateOne(
      { _id: serverId },
      { $set: telemetry },
      { session },
    );
  }

  async appendRound(
    event: Omit<FlRoundHistoryEntity, '_id'>,
    session: ClientSession,
  ) {
    await new this.rounds(event).save({ session });
  }

  async appendAudit(
    event: Omit<FlConfigAuditEntity, '_id'>,
    session: ClientSession,
  ) {
    await new this.audits(event).save({ session });
  }

  roundHistory(serverId: string, before?: string) {
    return this.page(this.rounds, serverId, before);
  }

  auditLogs(serverId: string, before?: string) {
    return this.page(this.audits, serverId, before);
  }

  private async page<
    T extends { _id: Types.ObjectId; timestamp: Date; serverId: string },
  >(model: Model<T>, serverId: string, before?: string) {
    const pivot =
      before &&
      (await model
        .findOne({ serverId, _id: new Types.ObjectId(before) })
        .select('timestamp')
        .lean<Pick<T, '_id' | 'timestamp'>>()
        .exec());
    if (before && !pivot) return null;

    const events = await model
      .find({
        serverId,
        ...(pivot && {
          $or: [
            { timestamp: { $lt: pivot.timestamp } },
            { timestamp: pivot.timestamp, _id: { $lt: pivot._id } },
          ],
        }),
      })
      .sort({ timestamp: -1, _id: -1 })
      .limit(pageSize + 1)
      .lean<T[]>()
      .exec();

    return {
      items: events.slice(0, pageSize).map(({ _id, ...event }) => event),
      nextCursor:
        events.length > pageSize
          ? events[pageSize - 1]._id.toHexString()
          : null,
    };
  }
}
