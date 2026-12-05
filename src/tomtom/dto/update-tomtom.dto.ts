import { PartialType } from '@nestjs/mapped-types';
import { CreateTomtomDto } from './create-tomtom.dto.js';

export class UpdateTomtomDto extends PartialType(CreateTomtomDto) {}
