import { Module, type OnModuleInit } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { applicationConfig } from '../../config/application.config.js';
import { TopologyStorageModule } from '../../topology/storage/topology-storage.module.js';
import { AuditModule } from '../audit/audit.module.js';
import { QuotaOrderEntity, QuotaOrderSchema } from '../billing/quota-order.entity.js';
import { WelcomeEmailService } from '../notifications/welcome-email.service.js';
import { MailModule } from '../notifications/mail.module.js';
import { AdminBootstrapService } from './admin-bootstrap.service.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import {
  RefreshSessionEntity,
  RefreshSessionSchema,
} from './entities/refresh-session.entity.js';
import { UserEntity, UserSchema } from './entities/user.entity.js';
import { GoogleOAuthService } from './google-oauth.service.js';
import { HumanAuthGuard } from './guards/human-auth.guard.js';
import { IdentityRepository } from './identity.repository.js';
import { UsersController } from './users.controller.js';
import { PasswordController } from './password.controller.js';
import { PasswordService } from './password.service.js';
import { UsersService } from './users.service.js';
import { AgentLeaseModule } from '../agents/agent-lease.module.js';

@Module({
  imports: [
    AgentLeaseModule,
    TopologyStorageModule,
    AuditModule,
    MailModule,
    JwtModule.registerAsync({
      inject: [applicationConfig.KEY],
      useFactory: (config: ConfigType<typeof applicationConfig>) => ({
        secret: config.auth.jwtSecret,
      }),
    }),
    MongooseModule.forFeature([
      { name: UserEntity.name, schema: UserSchema },
      { name: QuotaOrderEntity.name, schema: QuotaOrderSchema },
      { name: RefreshSessionEntity.name, schema: RefreshSessionSchema },
    ]),
  ],
  controllers: [AuthController, UsersController, PasswordController],
  providers: [
    AdminBootstrapService,
    AuthService,
    PasswordService,
    GoogleOAuthService,
    HumanAuthGuard,
    IdentityRepository,
    UsersService,
    WelcomeEmailService,
  ],
  exports: [
    AuthService,
    HumanAuthGuard,
    IdentityRepository,
    UsersService,
    MongooseModule,
  ],
})
export class IdentityModule implements OnModuleInit {
  constructor(
    @InjectModel(UserEntity.name) private readonly users: Model<UserEntity>,
    @InjectModel(RefreshSessionEntity.name)
    private readonly sessions: Model<RefreshSessionEntity>,
  ) {}

  async onModuleInit() {
    await Promise.all([this.users.init(), this.sessions.init()]);
  }
}
