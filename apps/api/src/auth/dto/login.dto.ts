import { IsNotEmpty, IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class LoginDto {
  @IsString()
  @IsNotEmpty()
  @MinLength(1)
  @MaxLength(200)
  password!: string;

  @IsString()
  @Matches(/^(?:\d{6}|[a-f0-9]{32})$/i)
  otp!: string;
}

export class ChangePasswordDto extends LoginDto {
  @IsString()
  @Matches(/\S/u)
  @MinLength(14)
  @MaxLength(200)
  newPassword!: string;
}
