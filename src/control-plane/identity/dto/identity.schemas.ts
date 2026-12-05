import { z } from 'zod';
import { UserRole } from '../entities/user.entity.js';

export const emailAddress = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email());

export const createUserSchema = z
  .strictObject({
    email: emailAddress,
    role: z.enum(UserRole),
    password: z.string().min(12).max(1024).optional(),
    googleSubject: z
      .string()
      .regex(/^\d{1,255}$/)
      .optional(),
  })
  .refine(({ password, googleSubject }) => Boolean(password || googleSubject));
