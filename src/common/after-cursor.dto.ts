import { IsOptional, IsUUID } from 'class-validator';

export class AfterCursorDto {
  @IsOptional()
  @IsUUID('4')
  after?: string;
}
