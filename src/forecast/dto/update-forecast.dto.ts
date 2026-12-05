import { PartialType } from '@nestjs/mapped-types';
import { CreateForecastDto } from './create-forecast.dto.js';

export class UpdateForecastDto extends PartialType(CreateForecastDto) {}
