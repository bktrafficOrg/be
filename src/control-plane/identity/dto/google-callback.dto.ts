import { IsString, Length } from 'class-validator';

export class GoogleCallbackDto {
  @IsString()
  @Length(1, 2048)
  code: string;

  @IsString()
  @Length(43, 43)
  state: string;
}
