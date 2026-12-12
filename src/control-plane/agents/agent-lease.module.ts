import { Module } from '@nestjs/common';
import { AgentLeaseService } from './agent-lease.service.js';

@Module({
  providers: [AgentLeaseService],
  exports: [AgentLeaseService],
})
export class AgentLeaseModule {}
