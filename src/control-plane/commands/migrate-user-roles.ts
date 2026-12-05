import { NestFactory } from '@nestjs/core';
import { getModelToken } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { AppModule } from '../../app.module.js';
import {
  LEGACY_USER_ROLE,
  UserEntity,
  UserRole,
} from '../identity/entities/user.entity.js';

const app = await NestFactory.createApplicationContext(AppModule);
try {
  const users = app.get<Model<UserEntity>>(getModelToken(UserEntity.name));
  const result = await users.updateMany(
    { role: LEGACY_USER_ROLE },
    { $set: { role: UserRole.USER } },
  );
  console.log(`Updated ${result.modifiedCount} user roles.`);
} finally {
  await app.close();
}
