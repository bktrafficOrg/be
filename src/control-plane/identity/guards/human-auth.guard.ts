import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { UserRole } from '../entities/user.entity.js';
import { AuthService } from '../auth.service.js';

export interface HumanPrincipal {
  userId: string;
  email: string;
  role: UserRole;
  authVersion: number;
}

export type HumanRequest = Request & { user: HumanPrincipal };

const ROLES = Symbol('roles');
export const Roles = (...roles: `${UserRole}`[]) => SetMetadata(ROLES, roles);

@Injectable()
export class HumanAuthGuard implements CanActivate {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<HumanRequest>();
    const token = /^Bearer (\S+)$/i.exec(
      request.headers.authorization ?? '',
    )?.[1];
    if (!token) throw new UnauthorizedException('Access token required.');
    const user = await this.auth.authenticate(token);
    const roles = this.reflector.getAllAndOverride<UserRole[]>(ROLES, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (roles && !roles.includes(user.role)) throw new ForbiddenException();
    request.user = user;
    return true;
  }
}
