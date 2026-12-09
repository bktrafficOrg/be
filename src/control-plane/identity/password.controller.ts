import {
  Body,
  Controller,
  Header,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
  StandardSchemaValidationPipe,
  UseGuards,
  UsePipes,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import {
  HumanAuthGuard,
  type HumanRequest,
} from './guards/human-auth.guard.js';
import { PasswordService } from './password.service.js';
import { emailAddress, newPasswordSchema } from './dto/identity.schemas.js';

const resetSchema = z.union([
  z.strictObject({
    email: emailAddress,
    code: z.string().regex(/^[0-9]{6}$/),
    newPassword: newPasswordSchema,
  }),
  // Previously issued high-entropy codes can still be used until they expire.
  z.strictObject({
    code: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    newPassword: newPasswordSchema,
  }),
]);

@Controller('auth/password')
@Throttle({ default: { limit: 10, ttl: 60_000 } })
@UsePipes(StandardSchemaValidationPipe)
export class PasswordController {
  constructor(
    @Inject(PasswordService) private readonly passwords: PasswordService,
  ) {}

  @Post('change')
  @UseGuards(HumanAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'no-store')
  change(
    @Body({
      schema: z.strictObject({
        currentPassword: z.string().min(1).max(1024),
        newPassword: newPasswordSchema,
      }),
    })
    body: { currentPassword: string; newPassword: string },
    @Req() request: HumanRequest,
  ) {
    return this.passwords.change(
      request.user,
      body.currentPassword,
      body.newPassword,
    );
  }

  @Post('forgot')
  @HttpCode(HttpStatus.ACCEPTED)
  @Header('Cache-Control', 'no-store')
  requestReset(
    @Body({
      schema: z.strictObject({
        email: emailAddress,
      }),
    })
    body: {
      email: string;
    },
  ) {
    return this.passwords.requestReset(body.email);
  }

  @Post('reset')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'no-store')
  reset(
    @Body({ schema: resetSchema })
    body: z.infer<typeof resetSchema>,
  ) {
    return this.passwords.reset(
      body.code,
      body.newPassword,
      'email' in body ? body.email : undefined,
    );
  }
}
