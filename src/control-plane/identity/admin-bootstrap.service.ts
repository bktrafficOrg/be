import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { hash } from 'argon2';
import { mongo, type Model } from 'mongoose';
import { applicationConfig } from '../../config/application.config.js';
import { UserEntity, UserRole, UserStatus } from './entities/user.entity.js';

@Injectable()
export class AdminBootstrapService {
  private readonly logger = new Logger(AdminBootstrapService.name);

  constructor(
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
    @InjectModel(UserEntity.name) private readonly users: Model<UserEntity>,
  ) {}

  async ensureAdmin() {
    const credentials = this.config.auth.bootstrapAdmin;
    if (!credentials) return;

    const { email, password } = credentials;
    await this.users.init();
    let account = await this.findAccount(email);
    if (!account) {
      try {
        await this.users.create({
          _id: randomUUID(),
          email,
          passwordHash: await hash(password),
          role: UserRole.ADMIN,
        });
        this.logger.log('Created the configured bootstrap admin.');
        return;
      } catch (error) {
        if (!(
          error instanceof mongo.MongoServerError && error.code === 11000
        )) {
          throw error;
        }

        // Another process may have inserted the account during startup.
        account = await this.findAccount(email);
        if (!account) throw error;
      }
    }

    if (
      account.role !== UserRole.ADMIN ||
      account.status !== UserStatus.ACTIVE
    ) {
      throw new Error(
        'BKTRAFFIC_BOOTSTRAP_ADMIN_EMAIL belongs to an account that is not an active admin. Configure a different email or resolve the account status.',
      );
    }
  }

  private findAccount(email: string) {
    return this.users
      .findOne({ email }, { role: 1, status: 1 })
      .read('primary')
      .lean()
      .exec();
  }
}
