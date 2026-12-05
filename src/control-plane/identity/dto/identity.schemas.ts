import { z } from 'zod';
import { UserRole } from '../entities/user.entity.js';

export const emailAddress = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email());

export const newPasswordSchema = z
  .string()
  .min(6)
  .max(1024)
  .regex(/\p{L}/u, 'Password must include a letter.')
  .regex(/[0-9]/, 'Password must include a digit.');

export const createUserSchema = z.strictObject({
  email: emailAddress,
  password: newPasswordSchema,
});

export const createOperatorUserSchema = z
  .strictObject({
    email: emailAddress,
    role: z.enum(UserRole),
    password: newPasswordSchema.optional(),
    googleSubject: z
      .string()
      .regex(/^\d{1,255}$/)
      .optional(),
  })
  .refine(({ password, googleSubject }) => Boolean(password || googleSubject));
