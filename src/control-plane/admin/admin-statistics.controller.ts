import { Controller, Get, Header, Inject, UseGuards } from '@nestjs/common';
import { UserRole } from '../identity/entities/user.entity.js';
import { HumanAuthGuard, Roles } from '../identity/guards/human-auth.guard.js';
import { AdminStatisticsService } from './admin-statistics.service.js';

@Controller('admin/stats')
@UseGuards(HumanAuthGuard)
@Roles(UserRole.ADMIN)
export class AdminStatisticsController {
  constructor(
    @Inject(AdminStatisticsService)
    private readonly statistics: AdminStatisticsService,
  ) {}

  @Get('users')
  @Header('Cache-Control', 'no-store')
  users() {
    return this.statistics.userOverview();
  }

  @Get('topology')
  @Header('Cache-Control', 'no-store')
  topology() {
    return this.statistics.topologyOverview();
  }
}
