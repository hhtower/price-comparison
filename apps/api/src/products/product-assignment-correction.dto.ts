import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsIn, IsObject, IsString, Matches, MaxLength, ValidateIf, ValidateNested } from 'class-validator';
import { CATALOG_FEATURE_KINDS, type CatalogFeatureKind } from '@price-comparison/catalog/membership-policy';

class HistoricalAssignmentEvidenceDto {
  @IsString() @Matches(/\S/u) @MaxLength(2000)
  name!: string;

  @IsString() @MaxLength(2000)
  spec!: string;

  @IsString() @Matches(/\S/u) @MaxLength(2000)
  reason!: string;
}

class MembershipCorrectionEvidenceDto {
  @IsString() @Matches(/\S/u) @MaxLength(250)
  path!: string;

  @IsString() @Matches(/\S/u) @MaxLength(1000)
  quote!: string;
}

class AssignmentHistoryCorrectionDto {
  @IsString() @Matches(/^[1-9][0-9]{0,18}$/u)
  id!: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsObject() @ValidateNested() @Type(() => HistoricalAssignmentEvidenceDto)
  historicalEvidence?: HistoricalAssignmentEvidenceDto;
}

export class ProductAssignmentCorrectionDto {
  @IsIn(['preview', 'apply'])
  mode!: 'preview' | 'apply';

  @IsString() @Matches(/\S/u) @MaxLength(2000)
  reason!: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsIn(CATALOG_FEATURE_KINDS)
  membershipKind?: CatalogFeatureKind;

  @ValidateIf((object, value) => object.membershipKind !== undefined || value !== undefined)
  @IsArray() @ArrayNotEmpty() @ArrayMaxSize(3)
  @IsObject({ each: true }) @ValidateNested({ each: true }) @Type(() => MembershipCorrectionEvidenceDto)
  membershipEvidence?: MembershipCorrectionEvidenceDto[];

  @ValidateIf((_, value) => value !== undefined)
  @IsArray() @ArrayNotEmpty() @ArrayMaxSize(100)
  @IsObject({ each: true }) @ValidateNested({ each: true }) @Type(() => AssignmentHistoryCorrectionDto)
  history?: AssignmentHistoryCorrectionDto[];

  @ValidateIf((object, value) => object.mode === 'apply' || value !== undefined)
  @IsString() @Matches(/^[a-f0-9]{64}$/u)
  fingerprint?: string;
}
