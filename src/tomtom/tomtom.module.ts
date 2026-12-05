import { Module } from '@nestjs/common';
import { TomtomService } from './tomtom.service.js';

@Module({
  providers: [TomtomService],
  exports: [TomtomService],
})
export class TomtomModule {}
