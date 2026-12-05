import {
  Body,
  Delete,
  Get,
  Patch,
  Post,
  Query,
  HttpCode,
  HttpStatus,
  Header,
  StandardSchemaValidationPipe,
  UsePipes,
  Controller,
  Inject,
  Param,
  ParseUUIDPipe,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { validateDto } from '../../common/validate-dto.pipe.js';
import { AfterCursorDto } from '../../common/after-cursor.dto.js';
import { createUserSchema } from './dto/identity.schemas.js';
import { UserStatusDto } from './dto/users.dto.js';
import { UserRole } from './entities/user.entity.js';
import {
  HumanAuthGuard,
  Roles,
  type HumanRequest,
} from './guards/human-auth.guard.js';
import { UsersService } from './users.service.js';

@Controller('users')
@UseGuards(HumanAuthGuard)
export class UsersController {
  constructor(@Inject(UsersService) private readonly users: UsersService) {}

  @Get()
  @Roles(UserRole.ADMIN)
  @Header('Cache-Control', 'no-store')
  listUsers(@Query(validateDto(AfterCursorDto)) { after }: AfterCursorDto) {
    return this.users.listUsers(after);
  }

  @Post()
  @Roles(UserRole.ADMIN)
  @UsePipes(StandardSchemaValidationPipe)
  createUser(
    @Body({ schema: createUserSchema })
    body: z.infer<typeof createUserSchema>,
    @Req() request: HumanRequest,
  ) {
    return this.users.createUser(request.user, body);
  }

  @Get('me')
  @Header('Cache-Control', 'no-store')
  profile(@Req() request: HumanRequest) {
    return this.users.getProfile(request.user);
  }

  @Patch('me')
  @UsePipes(StandardSchemaValidationPipe)
  @Header('Cache-Control', 'no-store')
  updateProfile(
    @Body({
      schema: z.strictObject({
        displayName: z.string().trim().min(1).max(100),
      }),
    })
    body: { displayName: string },
    @Req() request: HumanRequest,
  ) {
    return this.users.updateProfile(request.user, body.displayName);
  }

  @Delete('me')
  @Roles(UserRole.USER)
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteOwnAccount(@Req() request: HumanRequest) {
    return this.users.deleteAccount(
      request.user,
      request.user.userId,
      UserRole.USER,
    );
  }

  @Delete(':userId')
  @Roles(UserRole.ADMIN)
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteUser(
    @Param('userId', new ParseUUIDPipe({ version: '4' })) userId: string,
    @Req() request: HumanRequest,
  ) {
    return this.users.deleteAccount(request.user, userId, UserRole.ADMIN);
  }

  @Put(':userId/status')
  @Roles(UserRole.ADMIN)
  updateStatus(
    @Param('userId', new ParseUUIDPipe({ version: '4' })) userId: string,
    @Body(validateDto(UserStatusDto)) { status }: UserStatusDto,
    @Req() request: HumanRequest,
  ) {
    return this.users.updateUserStatus(request.user, userId, status);
  }
}
