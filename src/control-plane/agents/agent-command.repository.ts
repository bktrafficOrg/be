import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectModel, Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { AgentCommand, CommandResult } from './agent-command.dto.js';

const COMMAND_TTL_MS = 5 * 60_000;

@Schema({ collection: 'agent_commands' })
export class AgentCommandEntity {
  @Prop({ type: String, required: true })
  _id!: string;

  @Prop({ type: String, required: true })
  agentId!: string;

  @Prop({ type: String, enum: AgentCommand, required: true })
  command!: AgentCommand;

  @Prop({
    type: String,
    enum: ['PENDING', ...Object.values(CommandResult)],
    required: true,
  })
  status!: 'PENDING' | CommandResult;

  @Prop({ type: Date, required: true, expires: 0 })
  expiresAt!: Date;
}

export const AgentCommandSchema =
  SchemaFactory.createForClass(AgentCommandEntity);
AgentCommandSchema.index({ agentId: 1, status: 1, expiresAt: 1 });

@Injectable()
export class AgentCommandRepository {
  constructor(
    @InjectModel(AgentCommandEntity.name)
    private readonly commands: Model<AgentCommandEntity>,
  ) {}

  async enqueue(agentId: string, command: AgentCommand) {
    const commandId = randomUUID();
    const expiresAt = new Date(Date.now() + COMMAND_TTL_MS);
    await this.commands.create({
      _id: commandId,
      agentId,
      command,
      status: 'PENDING',
      expiresAt,
    });
    return { commandId, command, status: 'PENDING', expiresAt };
  }

  async pending(agentId: string) {
    const commands = await this.commands
      .find({
        agentId,
        status: 'PENDING',
        expiresAt: { $gt: new Date() },
      })
      .sort({ expiresAt: 1, _id: 1 })
      .lean()
      .exec();
    return commands.map(({ _id, command, expiresAt }) => ({
      commandId: _id,
      command,
      expiresAt,
    }));
  }

  async acknowledge(agentId: string, commandId: string, status: CommandResult) {
    await this.commands
      .updateOne(
        { _id: commandId, agentId, status: 'PENDING' },
        { $set: { status } },
      )
      .exec();
  }
}
