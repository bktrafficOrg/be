import { type Type, ValidationPipe } from '@nestjs/common';

export function validateDto(
  expectedType: Type<unknown>,
  { forbidNonWhitelisted = true }: { forbidNonWhitelisted?: boolean } = {},
) {
  return new ValidationPipe({
    expectedType,
    transform: true,
    whitelist: true,
    forbidNonWhitelisted,
    forbidUnknownValues: true,
  });
}
