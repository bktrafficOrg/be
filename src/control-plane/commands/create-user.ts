import { randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import { getModelToken } from '@nestjs/mongoose';
import { hash } from 'argon2';
import type { Model } from 'mongoose';
import { AppModule } from '../../app.module.js';
import { createUserSchema } from '../identity/dto/identity.schemas.js';
import { UserEntity } from '../identity/entities/user.entity.js';

const app = await NestFactory.createApplicationContext(AppModule);
try {
  const user = createUserSchema.safeParse({
    email: process.env.BKTRAFFIC_USER_EMAIL,
    role: process.env.BKTRAFFIC_USER_ROLE,
    password: process.env.BKTRAFFIC_USER_PASSWORD,
    googleSubject: process.env.BKTRAFFIC_USER_GOOGLE_SUBJECT,
  });
  if (!user.success) {
    throw new Error(
      'Set a valid user email, role, and password (12+ characters) or Google subject.',
    );
  }
  const { password, ...profile } = user.data;
  const users = app.get<Model<UserEntity>>(getModelToken(UserEntity.name));
  await users.init();
  const userId = randomUUID();
  await users.create({
    _id: userId,
    ...profile,
    ...(password && { passwordHash: await hash(password) }),
  });
  console.log(`Created user ${userId}.`);
} finally {
  await app.close();
}
