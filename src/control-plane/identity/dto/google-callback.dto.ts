import {
  IsOptional,
  IsString,
  Length,
  MaxLength,
  ValidateIf,
} from 'class-validator';

export class GoogleCallbackDto {
  @ValidateIf((query: GoogleCallbackDto) => query.error === undefined)
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  code?: string;

  @ValidateIf(
    (query: GoogleCallbackDto) =>
      query.error === undefined && Boolean(query.code),
  )
  @IsString()
  @Length(43, 43)
  state?: string;

  @IsOptional()
  @IsString()
  error?: string;

  @IsOptional()
  @IsString()
  error_description?: string;
}
