import {
  Controller,
  Get,
  Header,
  Module,
  NotFoundException,
  Param,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { VersionsService } from './versions.service.js';

@Controller('api/versions')
class VersionsController {
  constructor(private readonly versions: VersionsService) {}

  @Get(':component')
  @Header('Cache-Control', 'no-store')
  async getVersions(
    @Param('component') component: string,
    @Query('refresh') refresh: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    if (component !== 'agent' && component !== 'server') {
      throw new NotFoundException('Unknown image component');
    }
    const catalog = await this.versions.getVersions(
      component,
      refresh === 'true',
    );
    response.setHeader('X-Image-Repository', catalog.repository);
    return catalog.versions;
  }
}

@Module({
  controllers: [VersionsController],
  providers: [VersionsService],
})
export class VersionsModule {}
