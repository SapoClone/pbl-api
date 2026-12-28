import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { AI_RUN_KINDS, AiRunKind } from './ai-run.entity';

export class NamedBranchReqDto {
  @IsUUID()
  id!: string;

  @IsString()
  @MaxLength(200)
  name!: string;
}

export class StartAiRunReqDto {
  /** `branch`: compare the branches in from..to; `chat`: answer `question` */
  @IsIn(AI_RUN_KINDS)
  kind!: AiRunKind;

  @ValidateIf((dto: StartAiRunReqDto) => dto.kind === 'chat')
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  question?: string;

  /** Same id for every question of one conversation; absent starts a new one */
  @IsOptional()
  @IsUUID()
  conversationId?: string;

  @ValidateIf((dto: StartAiRunReqDto) => dto.kind === 'branch')
  @IsDateString({ strict: true })
  @MaxLength(10)
  from?: string;

  @ValidateIf((dto: StartAiRunReqDto) => dto.kind === 'branch')
  @IsDateString({ strict: true })
  @MaxLength(10)
  to?: string;

  /** Names of the branches (this service only knows ids); ids outside the caller's scope are ignored */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => NamedBranchReqDto)
  branches?: NamedBranchReqDto[];
}
