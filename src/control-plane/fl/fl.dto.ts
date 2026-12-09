import { schemaVersionSchema } from '../../common/schema-version.js';
import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import {
  IsArray,
  IsEnum,
  IsOptional,
  IsString,
  ValidateIf,
} from 'class-validator';
import { z } from 'zod';
import {
  AccessPolicy,
  admissionModeSchema,
  admissionModes,
  type AdmissionMode,
  QualityGateMode,
} from './fl-config.js';

export class FlConnectionPatchDto {
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: 'fl-grpc.bktraffic.online:443',
  })
  @IsOptional()
  @IsString()
  grpcAddr?: string | null;

  @ApiPropertyOptional({ enum: AccessPolicy })
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsEnum(AccessPolicy)
  accessPolicy?: AccessPolicy;

  @ApiPropertyOptional({ type: [String] })
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsArray()
  @IsString({ each: true })
  whitelistedAgentIds?: string[];
}

export class FlServerDetailDto {
  @ApiProperty({ format: 'uuid' })
  serverId: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ type: String, nullable: true })
  grpcAddr: string | null;

  @ApiProperty({ enum: AccessPolicy })
  accessPolicy: AccessPolicy;

  @ApiProperty({ type: [String] })
  whitelistedAgentIds: string[];
}

export const createFlServerSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  admissionMode: admissionModeSchema.optional(),
});

export const flHeartbeatSchema = z.strictObject({
  schemaVersion: schemaVersionSchema.optional(),
  appliedConfigVersion: z.int().nonnegative(),
  roundStatus: z.string().trim().min(1).max(64),
  validClientsCount: z.int().nonnegative(),
  modelVersion: z.string().trim().min(1).max(120),
  roundId: z.string().trim().min(1).max(120).optional(),
});

export const verifyFlAgentSchema = z.strictObject({
  apiKey: z.string().meta({
    writeOnly: true,
    format: 'password',
    description: 'Edge agent API key.',
  }),
});
export const setFlAgentAccessSchema = z.strictObject({ enabled: z.boolean() });
export const flHistoryQuerySchema = z.strictObject({
  before: z
    .string()
    .regex(/^[a-f0-9]{24}$/i)
    .optional(),
});

export class CreateFlServerDto implements z.infer<typeof createFlServerSchema> {
  @ApiProperty({ minLength: 1, maxLength: 120, example: 'HCMC FL server' })
  name: string;
  @ApiPropertyOptional({ enum: admissionModes })
  admissionMode?: AdmissionMode;
}

export class FlHeartbeatDto implements z.infer<typeof flHeartbeatSchema> {
  @ApiPropertyOptional({ example: 'v1' })
  schemaVersion?: string;

  @ApiProperty({ type: 'integer', minimum: 0, example: 1 })
  appliedConfigVersion: number;

  @ApiProperty({ minLength: 1, maxLength: 64, example: 'COLLECTING' })
  roundStatus: string;

  @ApiProperty({ type: 'integer', minimum: 0, example: 2 })
  validClientsCount: number;

  @ApiProperty({ minLength: 1, maxLength: 120, example: 'fl-r0001' })
  modelVersion: string;

  @ApiPropertyOptional({
    minLength: 1,
    maxLength: 120,
    example: '2',
    description: 'Stable identifier for the reported training round.',
  })
  roundId?: string;
}

export class VerifyFlAgentDto implements z.infer<typeof verifyFlAgentSchema> {
  @ApiProperty({
    writeOnly: true,
    format: 'password',
    description: 'Edge agent API key.',
  })
  apiKey: string;
}

export class SetFlAgentAccessDto implements z.infer<
  typeof setFlAgentAccessSchema
> {
  @ApiProperty({ example: true })
  enabled: boolean;
}

export class VerifiedFlAgentDto {
  @ApiProperty({ format: 'uuid' })
  agentId: string;

  @ApiProperty({ enum: ['VALID'] })
  status: 'VALID';
}

export class FlRoundConfigDto {
  @ApiProperty({ type: 'integer', minimum: 1, example: 2 })
  min_clients: number;

  @ApiProperty({
    type: 'integer',
    minimum: 1,
    example: 10,
    description: 'Must be at least min_clients.',
  })
  max_clients: number;

  @ApiProperty({ type: 'integer', minimum: 1, example: 1800 })
  round_timeout_sec: number;

  @ApiProperty({
    example: '0 2 * * *',
    description: 'Five-field APScheduler cron expression.',
  })
  schedule_cron: string;

  @ApiProperty({ example: 'Asia/Ho_Chi_Minh', description: 'IANA time zone.' })
  schedule_timezone: string;
}

export class FlFedproxConfigDto {
  @ApiProperty({ minimum: 0, example: 0.01 })
  proximal_mu: number;

  @ApiProperty({ minimum: 0, exclusiveMinimum: true, example: 0.001 })
  learning_rate: number;

  @ApiProperty({ type: 'integer', minimum: 1, example: 3 })
  local_epochs: number;

  @ApiProperty({ type: 'integer', minimum: 1, example: 16 })
  batch_size: number;
}

export class FlQualityGateDto {
  @ApiProperty({ enum: QualityGateMode, enumName: 'FlQualityGateMode' })
  mode: QualityGateMode;

  @ApiPropertyOptional({
    minimum: 0,
    example: 50,
    description: 'Required for ABSOLUTE and BOTH.',
  })
  max_abs_loss?: number;

  @ApiPropertyOptional({
    minimum: 0,
    exclusiveMinimum: true,
    example: 2.5,
    description: 'Required for RATIO and BOTH.',
  })
  max_loss_ratio_vs_baseline?: number;
}

class FlRoundConfigPatchDto extends PartialType(FlRoundConfigDto) {}
class FlFedproxConfigPatchDto extends PartialType(FlFedproxConfigDto) {}
class FlQualityGatePatchDto extends PartialType(FlQualityGateDto) {}

export class FlConfigPatchDto {
  @ApiPropertyOptional({ type: 'integer', minimum: 1, example: 5 })
  local_training_epochs?: number;

  @ApiPropertyOptional({
    example: '0 3 * * *',
    description:
      'Five-field schedule for on-device training. The agent defaults to 03:00 in its time zone and requires at least 96 new 15-minute buckets with actual observations.',
  })
  local_training_cron?: string;

  @ApiPropertyOptional({ example: true })
  training_enabled?: boolean;
  @ApiPropertyOptional({ enum: admissionModes })
  admissionMode?: AdmissionMode;

  @ApiPropertyOptional({ type: FlRoundConfigPatchDto })
  round?: FlRoundConfigPatchDto;

  @ApiPropertyOptional({ type: FlFedproxConfigPatchDto })
  fedprox?: FlFedproxConfigPatchDto;

  @ApiPropertyOptional({
    type: FlQualityGatePatchDto,
    description:
      'When mode is provided, include every threshold required by that mode.',
  })
  quality_gate?: FlQualityGatePatchDto;
}

export class FlConfigSnapshotDto {
  @ApiPropertyOptional({ type: 'integer', minimum: 1, example: 5 })
  local_training_epochs?: number;

  @ApiPropertyOptional({
    example: '0 3 * * *',
    description:
      'Five-field schedule for on-device training. The agent defaults to 03:00 in its time zone and requires at least 96 new 15-minute buckets with actual observations.',
  })
  local_training_cron?: string;

  @ApiProperty({ type: 'integer', minimum: 1, example: 1 })
  configVersion: number;

  @ApiProperty({ example: false })
  training_enabled: boolean;
  @ApiProperty({ enum: admissionModes })
  admissionMode: AdmissionMode;

  @ApiProperty({ type: FlRoundConfigDto })
  round: FlRoundConfigDto;

  @ApiProperty({ type: FlFedproxConfigDto })
  fedprox: FlFedproxConfigDto;

  @ApiProperty({ type: FlQualityGateDto })
  quality_gate: FlQualityGateDto;
}

export class FlConfigDto extends FlConfigSnapshotDto {
  @ApiProperty({ format: 'uuid' })
  serverId: string;
}

export class RegisteredFlServerDto extends FlConfigDto {
  @ApiProperty({ example: 'HCMC FL server' })
  name: string;

  @ApiProperty({
    description: 'Server bearer credential returned only at registration.',
  })
  apiKey: string;
}

export class FlServerSummaryDto {
  @ApiProperty({ example: 'v1' })
  schemaVersion: string;

  @ApiProperty({ format: 'uuid' })
  serverId: string;

  @ApiProperty({ example: 'HCMC FL server' })
  name: string;

  @ApiProperty({ example: true })
  training_enabled: boolean;
  @ApiProperty({ enum: admissionModes })
  admissionMode: AdmissionMode;

  @ApiProperty({ type: 'integer', minimum: 1 })
  configVersion: number;

  @ApiProperty({ type: 'integer', minimum: 0 })
  appliedConfigVersion: number;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastHeartbeat: Date | null;

  @ApiProperty({ enum: ['ONLINE', 'OFFLINE'] })
  status: 'ONLINE' | 'OFFLINE';

  @ApiProperty({ type: String, nullable: true, example: 'COLLECTING' })
  currentRoundStatus: string | null;

  @ApiProperty({ type: String, nullable: true, example: '2' })
  currentRoundId: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'fl-r0001' })
  currentModelVersion: string | null;

  @ApiProperty({ type: 'integer', minimum: 0 })
  validClientsCount: number;
}

export class FlRoundHistoryDto {
  @ApiProperty({ format: 'uuid' })
  serverId: string;

  @ApiProperty({ type: String, format: 'date-time' })
  timestamp: Date;

  @ApiProperty({ type: String, nullable: true, example: '2' })
  roundId: string | null;

  @ApiProperty({ example: 'COLLECTING' })
  roundStatus: string;

  @ApiProperty({ type: 'integer', minimum: 0 })
  appliedConfigVersion: number;

  @ApiProperty({ type: 'integer', minimum: 0 })
  validClientsCount: number;

  @ApiProperty({ example: 'fl-r0001' })
  modelVersion: string;
}

export class FlConfigAuditDto {
  @ApiProperty({ format: 'uuid' })
  serverId: string;

  @ApiProperty({ format: 'uuid' })
  changedBy: string;

  @ApiProperty({ type: String, format: 'date-time' })
  timestamp: Date;

  @ApiProperty({ type: FlConfigSnapshotDto })
  oldValues: FlConfigSnapshotDto;

  @ApiProperty({ type: FlConfigSnapshotDto })
  newValues: FlConfigSnapshotDto;
}

class FlHistoryPageDto {
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Pass as before to read the next page.',
  })
  nextCursor: string | null;
}

export class FlRoundHistoryPageDto extends FlHistoryPageDto {
  @ApiProperty({ type: [FlRoundHistoryDto] })
  items: FlRoundHistoryDto[];
}

export class FlConfigAuditPageDto extends FlHistoryPageDto {
  @ApiProperty({ type: [FlConfigAuditDto] })
  items: FlConfigAuditDto[];
}
