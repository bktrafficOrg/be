import { IsEnum } from 'class-validator';
import { UserStatus } from '../entities/user.entity.js';

export class UserStatusDto {
  @IsEnum(UserStatus)
  status: UserStatus;
}
