import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AllowedBranches, CurrentUser, RequirePermission } from '@pbl/auth';
import { AiRunsService } from './ai-runs.service';
import { StartAiRunReqDto } from './ai.dto';

@ApiTags('insight-ai')
@ApiBearerAuth()
@Controller('api/v1/insight/ai')
export class AiController {
  constructor(private readonly runs: AiRunsService) {}

  @ApiOperation({
    summary: 'Ask the AI about the store reports',
    description:
      'Answers in the background: read the run until it is `done` or `failed`. 503 (N004) when no AI key is configured, 429 (N005) past the daily limit of the store.',
  })
  @Post('runs')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermission('reports.view')
  start(
    @CurrentUser('id') accountId: string,
    @AllowedBranches() scope: string[] | null,
    @Body() body: StartAiRunReqDto,
  ) {
    return this.runs.start(accountId, scope, body);
  }

  @ApiOperation({
    summary: 'Read one of my AI runs',
    description: 'A run of another account or store is 404.',
  })
  @Get('runs/:id')
  @RequirePermission('reports.view')
  get(
    @CurrentUser('id') accountId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.runs.get(accountId, id);
  }
}
