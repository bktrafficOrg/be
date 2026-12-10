import { randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import { getModelToken } from '@nestjs/mongoose';
import { hash } from 'argon2';
import type { Model } from 'mongoose';
import { AppModule } from '../../app.module.js';
import { WelcomeEmailService } from '../notifications/welcome-email.service.js';
import { UsersService } from '../identity/users.service.js';
import { createOperatorUserSchema } from '../identity/dto/identity.schemas.js';
import {
  LEGACY_USER_ROLE,
  UserEntity,
  UserRole,
} from '../identity/entities/user.entity.js';

const app = await NestFactory.createApplicationContext(AppModule);
try {
  const user = createOperatorUserSchema.safeParse({
    email: process.env.BKTRAFFIC_USER_EMAIL,
    role:
      process.env.BKTRAFFIC_USER_ROLE === LEGACY_USER_ROLE
        ? UserRole.USER
        : process.env.BKTRAFFIC_USER_ROLE,
    password: process.env.BKTRAFFIC_USER_PASSWORD,
    googleSubject: process.env.BKTRAFFIC_USER_GOOGLE_SUBJECT,
  });
  if (!user.success) {
    throw new Error(
      'Set a valid user email and role, and supply a Google subject or a password with at least 6 characters, including a letter and a digit.',
    );
  }
  const { password, ...profile } = user.data;
  if (profile.role === UserRole.USER) {
    const created = await app.get(UsersService).registerOperatorUser({
      email: profile.email,
      googleSubject: profile.googleSubject,
      password,
    });
    await app.get(WelcomeEmailService).send(created);
    console.log(`Created user ${created._id}.`);
  } else {
    const users = app.get<Model<UserEntity>>(getModelToken(UserEntity.name));
    const userId = randomUUID();
    await users.create({
      _id: userId,
      ...profile,
      ...(password && { passwordHash: await hash(password) }),
    });
    console.log(`Created user ${userId}.`);
  }
} finally {
  await app.close();
}
