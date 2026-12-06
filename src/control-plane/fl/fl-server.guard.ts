import {
  Inject,
  Injectable,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request } from 'express';
import { uuid } from '../../common/uuid.schema.js';
import { FlService } from './fl.service.js';

@Injectable()
export class FlServerGuard implements CanActivate {
  constructor(@Inject(FlService) private readonly service: FlService) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<Request>();
    const serverId = uuid.safeParse(request.params.serverId);
    if (!serverId.success)
      throw new UnauthorizedException('Invalid FL server credential.');
    const token = /^Bearer (\S+)$/i.exec(
      request.headers.authorization ?? '',
    )?.[1];
    await this.service.authenticateServer(serverId.data, token);
    return true;
  }
}
