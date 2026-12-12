import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  Max,
  Min,
  Validate,
  ValidateIf,
  ValidateNested,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator';
import { cronSchema } from '../../common/cron.schema.js';
import { flModes, type FlMode } from './entities/agent.entity.js';

@ValidatorConstraint({ name: 'localTrainingCron' })
class LocalTrainingCron implements ValidatorConstraintInterface {
  validate(value: unknown) {
    return cronSchema.safeParse(value).success;
  }

  defaultMessage() {
    return 'Use a five-field APScheduler cron expression.';
  }
}

class LocalTrainingConfigDto {
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsBoolean()
  enforceMinBuckets?: boolean;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(10000)
  minTrainingBuckets?: number;
}

export class AgentConfigDto {
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsBoolean()
  autoLocalTrainEnabled?: boolean;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsIn(flModes)
  flMode?: FlMode;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsBoolean()
  shareNodeData?: boolean;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  localTrainingEpochs?: number;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @Validate(LocalTrainingCron)
  localTrainingCron?: string;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => LocalTrainingConfigDto)
  localTraining?: LocalTrainingConfigDto;
}
