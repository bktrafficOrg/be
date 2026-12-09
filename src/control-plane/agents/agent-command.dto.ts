import { IsEnum } from 'class-validator';

export enum AgentCommand {
  FORCE_AGGREGATE = 'FORCE_AGGREGATE',
  FORCE_TRAIN = 'FORCE_TRAIN',
  FORCE_TRAIN_IGNORE_CKPT = 'FORCE_TRAIN_IGNORE_CKPT',
}

export enum CommandResult {
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
}

export class CreateAgentCommandDto {
  @IsEnum(AgentCommand)
  command!: AgentCommand;
}

export class CommandAckDto {
  @IsEnum(CommandResult)
  status!: CommandResult;
}
