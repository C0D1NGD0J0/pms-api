import color from 'colors';
import crypto from 'crypto';
import bunyan from 'bunyan';
import * as nanoid from 'nanoid';
import { Types } from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { envVariables } from '@shared/config';
import { parsePhoneNumber } from 'libphonenumber-js';
import { ForbiddenError } from '@shared/customErrors';
import { Country, State, City } from 'country-state-city';
import { NextFunction, Response, Request } from 'express';
import { IUserRole, ROLES } from '@shared/constants/roles.constants';
import type { IPaystackSavedCard } from '@interfaces/profile.interface';
import {
  AsyncRequestHandler,
  ExtractedMediaFile,
  IPaginateResult,
  MulterFile,
  FileType,
} from '@interfaces/utils.interface';

import { ErrorLogArchive } from './errorLogArchive';
import {
  AI_UNKNOWN_MODEL_PRICING_PER_MTOK,
  CRON_HEARTBEAT_MAX_AGE_MS,
  AI_MODEL_PRICING_PER_MTOK,
  JWT_KEY_NAMES,
} from './constants';

let errorLogArchive: ErrorLogArchive | null = null;

/** Shared S3 error-log archive; production only, and only when ERROR_LOG_ARCHIVE_ENABLED=true */
export function getErrorLogArchive(): ErrorLogArchive | null {
  const { ENV, ERROR_LOG_ARCHIVE_ENABLED } = envVariables.SERVER;
  if (ENV !== 'production' || !ERROR_LOG_ARCHIVE_ENABLED) return null;
  if (!errorLogArchive) {
    errorLogArchive = new ErrorLogArchive({
      flushIntervalMs: envVariables.SERVER.ERROR_LOG_ARCHIVE_FLUSH_MS,
      environment: envVariables.SERVER.ENV,
      processType: envVariables.SERVER.PROCESS_TYPE,
    });
  }
  return errorLogArchive;
}

const loggers = new WeakMap<object, bunyan>();
const loggerKeys = new Map<string, object>();

/**
 * Creates a customized Bunyan logger instance with color-coded console output
 * @param name - The name of the logger to create
 * @param options - Optional configuration for the logger
 * @returns A configured Bunyan logger instance
 */
export function createLogger(name: string) {
  const MAX_LOGGERS = 100;
  const LOG_LEVELS: Record<string, number> = {
    INFO: 30,
    ERROR: 50,
    DEBUG: 20,
    WARN: 40,
    TRACE: 10,
    FATAL: 60,
  };

  // Check if logger exists
  let loggerKey = loggerKeys.get(name);
  if (loggerKey) {
    const existingLogger = loggers.get(loggerKey);
    if (existingLogger) {
      return existingLogger;
    }
  }

  // Clean up old loggers if we're at the limit
  if (loggerKeys.size >= MAX_LOGGERS) {
    const oldestKey = loggerKeys.keys().next().value;
    if (oldestKey) {
      const keyToDelete = loggerKeys.get(oldestKey);
      if (keyToDelete) {
        loggers.delete(keyToDelete);
      }
      loggerKeys.delete(oldestKey);
    }
  }

  const customStream = {
    write: (record: unknown) => {
      try {
        // Completely avoid property access by stringifying the entire record first
        let recordString: string;
        try {
          recordString = JSON.stringify(record);
        } catch {
          // Fallback if JSON.stringify fails due to circular references or symbols
          recordString = String(record);
        }

        let parsedRecord: any;
        try {
          parsedRecord = JSON.parse(recordString);
        } catch {
          parsedRecord = { name: 'UNKNOWN', msg: recordString, level: 30 };
        }

        const serviceName = parsedRecord?.name || 'UNKNOWN';
        const message = parsedRecord?.msg || '';
        const level = parsedRecord?.level || 30;

        let output = `${serviceName}: ${message}`;

        switch (level) {
          case LOG_LEVELS.TRACE:
            output = color.green.bold(output);
            break;
          case LOG_LEVELS.ERROR:
          case LOG_LEVELS.FATAL:
            output = color.red.bold(output);
            break;
          case LOG_LEVELS.DEBUG:
            output = color.cyan(output);
            break;
          case LOG_LEVELS.WARN:
            output = color.yellow.italic(output);
            break;
          case LOG_LEVELS.INFO:
            output = color.grey(output);
            break;
          default:
            output = color.grey.bold(output);
        }

        console.log(output);
      } catch (err) {
        console.error('Logging Error:', err);
      }
    },
  };

  const resolvedEnv = envVariables.SERVER.ENV;
  const isDevLike = resolvedEnv === 'development' || resolvedEnv === 'dev';
  const forceConsole = envVariables.SERVER.ENABLE_CONSOLE_LOGS;
  const archive = getErrorLogArchive();

  // Dev/ENABLE_CONSOLE_LOGS: colorized console output (type: 'raw')
  // Production: structured JSON to stdout for Railway log drains (type: 'stream')
  const logger = bunyan.createLogger({
    name,
    level: LOG_LEVELS[(envVariables.SERVER.LOG_LEVEL || 'info').toUpperCase()] ?? LOG_LEVELS.INFO,
    streams: [
      isDevLike || forceConsole
        ? { type: 'raw' as const, stream: customStream }
        : { type: 'stream' as const, stream: process.stdout },
      ...(archive ? [{ type: 'raw' as const, level: LOG_LEVELS.ERROR, stream: archive }] : []),
    ],
  });
  loggerKey = {};
  loggerKeys.set(name, loggerKey);
  loggers.set(loggerKey, logger);

  return logger;
}

/**
 * Sets an authentication cookie in the HTTP response
 * @param cookieName - The name of the JWT cookie
 * @param token - The JWT token to store in the cookie
 * @param res - Express response object
 * @param cookieOptions - Optional cookie settings to override defaults
 * @returns The modified response object with cookie set
 */
export function setAuthCookies(
  data: { accessToken: string; refreshToken: string; rememberMe?: boolean },
  res: Response
) {
  if (!data.accessToken && !data.refreshToken) {
    throw new Error('One or both tokens are required.');
  }

  const isDev = envVariables.SERVER.ENV === 'development';
  let opts: Record<string, any>;
  let bearerJwt: string;

  if (data.refreshToken) {
    opts = {
      path: '/api/v1/auth/refresh_token', // Only accessible on the refresh endpoint
      httpOnly: true,
      sameSite: isDev ? ('lax' as const) : ('none' as const),
      secure: !isDev,
    };
    bearerJwt = `Bearer ${data.refreshToken}`;
    if (data.rememberMe) {
      opts.maxAge = convertTimeToSecondsAndMilliseconds(
        envVariables.JWT.EXTENDED_REFRESH_TOKEN_EXPIRY
      ).milliseconds;
    }
    res.cookie(JWT_KEY_NAMES.REFRESH_TOKEN, bearerJwt, opts);
  }

  if (data.accessToken) {
    opts = {
      path: '/',
      httpOnly: true,
      sameSite: isDev ? ('lax' as const) : ('none' as const),
      secure: !isDev,
    };
    bearerJwt = `Bearer ${data.accessToken}`;
    if (data.rememberMe) {
      opts.maxAge = convertTimeToSecondsAndMilliseconds(
        envVariables.JWT.EXTENDED_ACCESS_TOKEN_EXPIRY
      ).milliseconds;
    }
    res.cookie(JWT_KEY_NAMES.ACCESS_TOKEN, bearerJwt, opts);
  }

  return res;
}

/**
 * Converts a user role string to IUserRole enum value
 * @param userRole - The user role string to convert (case-insensitive)
 * @returns The corresponding IUserRole enum value
 * @throws Error if the role string is invalid or not supported
 */
export function convertUserRoleToEnum(userRole: string): IUserRole {
  if (!userRole || typeof userRole !== 'string') {
    throw new Error('User role must be a non-empty string');
  }

  // First, try to find the role in ROLES constants (case-insensitive)
  const roleValue = Object.values(ROLES).find(
    (role) => role.toLowerCase() === userRole.toLowerCase()
  );
  if (roleValue) {
    return roleValue as IUserRole;
  }

  // Fallback: try enum lookup for backward compatibility
  const upperRole = userRole.trim().toUpperCase() as keyof typeof IUserRole;
  const enumValue = IUserRole[upperRole];
  if (enumValue) {
    return enumValue;
  }

  const validRoles = Object.values(ROLES).join(', ');
  throw new Error(`Invalid user role: "${userRole}". Valid roles are: ${validRoles}`);
}

/**
 * Validates if a string is a valid phone number across multiple formats.
 * A number without a leading '+' is read as country code + number (e.g. '14165551234'),
 * so a local number like '08031234567' fails, but one that starts with its country code passes.
 * @param phoneNumber - The phone number string to validate
 * @returns Boolean indicating if the phone number is valid
 */
export function isValidPhoneNumber(phoneNumber: string): boolean {
  if (!phoneNumber) {
    return false;
  }

  const trimmedNumber = phoneNumber.trim();
  if (!trimmedNumber || trimmedNumber.length > 17) {
    return false;
  }

  try {
    // Add '+' prefix only if not present and the number starts with a digit
    if (!trimmedNumber.startsWith('+') && !/^\d/.test(trimmedNumber)) {
      return false;
    }

    const normalizedNumber = trimmedNumber.startsWith('+') ? trimmedNumber : `+${trimmedNumber}`;
    const parsedNumber = parsePhoneNumber(normalizedNumber);
    return !!parsedNumber && parsedNumber.isValid();
  } catch (error) {
    return false;
  }
}

/**
 * Generates a random hash string using SHA-256
 * @param opts - {
  byteLength?: number;
  algorithm?: 'sha256' | 'sha512' | 'md5';
  usenano?: boolean;
}
 * @returns A hexadecimal string representation of the hash
 * @throws Error if crypto operations fail
 */
export function hashGenerator(hashOpts: { byteLength?: number; algorithm?: string }): string {
  try {
    const { byteLength = 16, algorithm = 'sha256' } = hashOpts;
    const token = crypto.randomBytes(byteLength).toString('hex');
    return crypto.createHash(algorithm).update(token).digest('hex');
  } catch (error) {
    throw new Error(`Failed to generate hash: ${error.message}`);
  }
}

/**
 * Returns a valid phone number in E.164 (+15145550123) so stored numbers match the model's format
 * (e.g. "+1.514.555.0123" passes isValidPhoneNumber but not the model). Invalid or empty input is
 * returned unchanged for validation to reject.
 */
export function toE164PhoneNumber(phoneNumber?: string): string | undefined {
  if (!phoneNumber || !isValidPhoneNumber(phoneNumber)) return phoneNumber;
  const trimmed = phoneNumber.trim();
  return parsePhoneNumber(trimmed.startsWith('+') ? trimmed : `+${trimmed}`).number;
}

/**
 * Wraps an async Express request handler to properly catch and forward errors to Express error middleware
 * @param fn - The async request handler function to wrap
 * @returns A wrapped function that forwards errors to the next middleware
 */
export function asyncWrapper(fn: AsyncRequestHandler) {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(fn(req as any, res, next)).catch((err) => {
      return next(err);
    });
  };
}

/** True when the worker finished a cron job recently enough (see CRON_HEARTBEAT_MAX_AGE_MS). */
export function isCronHeartbeatFresh(lastSuccessAt: number | null, now = Date.now()): boolean {
  return lastSuccessAt !== null && now - lastSuccessAt < CRON_HEARTBEAT_MAX_AGE_MS;
}

/** The visitor's real IP: behind Cloudflare it arrives in CF-Connecting-IP, otherwise Express's req.ip. */
export function getClientIp(req: Request): string {
  return req.get('cf-connecting-ip') || req.ip || req.socket?.remoteAddress || '';
}

/** One-way digest for single-use tokens we store (the plaintext only ever travels in the email link). */
export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Extracts and standardizes file information from Multer file objects
 * @param files - A Multer file object or array of file objects
 * @param actorId - The ID of the user who uploaded the files
 * @param allowedTypes - Optional array of allowed file types (e.g., ['image', 'document'])
 * @returns An array of standardized file information objects
 * @throws Error if any files have invalid types when allowedTypes is provided
 */
export const extractMulterFiles = (
  files: MulterFile,
  actorId?: string,
  allowedTypes?: FileType[]
): ExtractedMediaFile[] => {
  if (!files) {
    return [];
  }

  const result: ExtractedMediaFile[] = [];
  const extractFile = (file: any) => {
    const mimeTypePrefix = file.mimetype.split('/')[0];

    if (allowedTypes && !allowedTypes.includes(mimeTypePrefix as FileType)) {
      throw new Error(
        `File type '${mimeTypePrefix}' is not allowed. Allowed types: ${allowedTypes.join(', ')}`
      );
    }

    result.push({
      fieldName: file.fieldname,
      mimeType: file.mimetype,
      path: file.path,
      originalFileName: file.originalname,
      filename: file.filename,
      fileSize: file.size,
      uploadedBy: actorId || '',
      url: '',
      key: '',
      status: 'pending',
      uploadedAt: file.uploadedAt || new Date().toISOString(),
    });
  };

  if (Array.isArray(files)) {
    files.forEach(extractFile);
  } else {
    for (const key in files) {
      if (Array.isArray(files[key])) {
        files[key].forEach(extractFile);
      }
    }
  }

  return result;
};

/**
 * Generates a shortened UID
 * @param length - The desired length of the shortened UID (default: 9)
 * @returns The shortened UID string
 */
export function generateShortUID(length = 12): string {
  if (length) {
    return nanoid.nanoid(length).toUpperCase();
  }
  return uuidv4();
}

/**
 * Generates pagination metadata for query results
 * @param count - The total number of items in the collection
 * @param skip - The number of items to skip (offset)
 * @param limit - The maximum number of items per page
 * @returns An object containing pagination metadata
 * @throws Error if negative values are provided
 */
export const paginateResult = (count: number, skip = 0, limit = 10): IPaginateResult => {
  if (count < 0 || skip < 0 || limit <= 0) {
    throw new Error(
      'Invalid pagination parameters: count and skip must be non-negative, limit must be positive'
    );
  }

  const normalizedLimit = Math.max(1, limit);
  const totalPages = Math.max(1, Math.ceil(count / normalizedLimit));
  const currentPage = Math.min(totalPages, Math.max(1, Math.floor(skip / normalizedLimit) + 1));

  const result: IPaginateResult = {
    total: count,
    perPage: normalizedLimit,
    totalPages,
    currentPage,
    hasMoreResource: currentPage < totalPages,
  };

  return result;
};

// Cache for city, state, and country data to prevent memory leaks
let cachedCities: any[] | null = null;
let cachedStates: any[] | null = null;
let cachedCountries: any[] | null = null;

const getCachedCities = (): any[] => {
  if (!cachedCities) {
    cachedCities = City.getAllCities();
  }
  return cachedCities;
};

const getCachedStates = (): any[] => {
  if (!cachedStates) {
    cachedStates = State.getAllStates();
  }
  return cachedStates;
};

const getCachedCountries = (): any[] => {
  if (!cachedCountries) {
    cachedCountries = Country.getAllCountries();
  }
  return cachedCountries;
};

/**
 * Validates location with flexible parsing
 * Handles multiple formats:
 * - "Loyalist, Ontario Canada" (comma-separated)
 * - "Lagos Nigeria" (space-separated)
 * - "New York" (single city)
 * - "New York, NY" (city + state abbreviation)
 * - "Toronto, ON" (city + state/province)
 * - "Canada" (country only)
 * @param location The location string to validate
 * @returns {boolean} True if the location contains a valid city, state, or country
 */
export const isValidLocation = (location: string): boolean => {
  if (!location || location.trim().length < 2) return false;

  const normalized = location.trim().toLowerCase();

  const isDirectCity = getCachedCities().some((city) => city.name.toLowerCase() === normalized);
  if (isDirectCity) return true;

  const isDirectCountry = getCachedCountries().some(
    (country) => country.name.toLowerCase() === normalized
  );
  if (isDirectCountry) return true;

  const commaParts = normalized
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  for (const part of commaParts) {
    const isCity = getCachedCities().some((city) => city.name.toLowerCase() === part);
    if (isCity) return true;

    // Check if it's a state (name or abbreviation like "NY", "CA")
    const isState = getCachedStates().some(
      (state) => state.name.toLowerCase() === part || state.isoCode.toLowerCase() === part
    );
    if (isState) return true;

    const isCountry = getCachedCountries().some(
      (country) => country.name.toLowerCase() === part || country.isoCode.toLowerCase() === part
    );
    if (isCountry) return true;
  }

  const spaceParts = normalized.split(/\s+/).filter((p) => p.length > 1);
  for (const part of spaceParts) {
    const isCity = getCachedCities().some((city) => city.name.toLowerCase() === part);
    if (isCity) return true;

    // Check if it's a state (name or abbreviation)
    const isState = getCachedStates().some(
      (state) => state.name.toLowerCase() === part || state.isoCode.toLowerCase() === part
    );
    if (isState) return true;

    const isCountry = getCachedCountries().some(
      (country) => country.name.toLowerCase() === part || country.isoCode.toLowerCase() === part
    );
    if (isCountry) return true;
  }

  return false;
};

/**
 * Get location details for a city or country
 * @param location The city or country name
 * @returns Location details or null if not found
 */
export const getLocationDetails = (location: string): string | null => {
  if (!location) return null;

  const normalizedLocation = location.trim().toLowerCase();

  // Exact city match
  const matchingCity = getCachedCities().find(
    (city) => city.name.toLowerCase() === normalizedLocation
  );
  if (matchingCity) {
    const country = Country.getCountryByCode(matchingCity.countryCode);
    return `${matchingCity.name}, ${country?.name}`;
  }

  // Exact country match
  const matchingCountry = getCachedCountries().find(
    (country) => country.name.toLowerCase() === normalizedLocation
  );
  if (matchingCountry) {
    return `${matchingCountry.name}`;
  }

  // Compound format: "City[, State/Province], Country"
  const parts = location
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length >= 2) {
    const cityPart = parts[0].toLowerCase();
    const countryPart = parts[parts.length - 1].toLowerCase();

    const country = getCachedCountries().find(
      (c) => c.name.toLowerCase() === countryPart || c.isoCode.toLowerCase() === countryPart
    );

    if (country) {
      const city = getCachedCities().find(
        (c) => c.name.toLowerCase() === cityPart && c.countryCode === country.isoCode
      );
      // Return verified city+country, or fall back to raw city part + verified country
      return city ? `${city.name}, ${country.name}` : `${parts[0]}, ${country.name}`;
    }
  }

  return null;
};

/**
 * Extracts the ISO-2 country code from a location string.
 * Relies on getLocationDetails() to normalize the input first.
 * Returns null if the country cannot be resolved.
 *
 * @example
 * getCountryCodeFromLocation('Lagos, Nigeria') // → 'NG'
 * getCountryCodeFromLocation('Toronto, ON')    // → 'CA'
 * getCountryCodeFromLocation('Japan')          // → 'JP'
 */
export const getCountryCodeFromLocation = (location: string): string | null => {
  const normalized = getLocationDetails(location);
  if (!normalized) return null;
  // normalized is "City, Country" or "Country"
  const parts = normalized.split(', ');
  const countryName = parts[parts.length - 1].trim();
  const match = getCachedCountries().find(
    (c) => c.name.toLowerCase() === countryName.toLowerCase()
  );
  return match?.isoCode ?? null;
};

/**
 * The country a location names itself ("Lagos, Nigeria", "Toronto, Ontario, Canada", "Nigeria").
 * Unlike getCountryCodeFromLocation it never guesses from a bare city name, which is ambiguous:
 * "London" exists in Canada, the UK and the US, and "Lagos" in Nigeria and Portugal. Signup
 * uses it because the country sets the account's currency and how rent is collected.
 */
export const getStatedCountryCode = (location: string): string | null => {
  const parts = (location ?? '')
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  const last = parts[parts.length - 1];
  if (!last) return null;
  const country = getCachedCountries().find(
    (c) => c.name.toLowerCase() === last || (parts.length > 1 && c.isoCode.toLowerCase() === last)
  );
  return country?.isoCode ?? null;
};

/**
 * Converts time expressions like '1d', '120min', '60s', '1 day', '2 days', '120 mins' into seconds and milliseconds.
 * Supported units are 'd' (days), 'h' (hours), 'm' (minutes), 's' (seconds), 'day', 'days', 'min', 'mins'.
 *
 * @param {string} timeStr The time string to convert.
 * @returns {object} An object containing the time in seconds and milliseconds.
 */
export const convertTimeToSecondsAndMilliseconds = (
  timeStr: string
): { seconds: number; milliseconds: number } => {
  const timePattern = /^(\d+)\s?(d|day|days|h|hour|hours|m|min|mins|s|sec|secs|second|seconds)$/i;
  const match = timeStr.match(timePattern);

  if (!match) {
    throw new Error(
      "Invalid time format. Please use 'd', 'day', 'days', 'h', 'hour', 'hours', 'm', 'min', 'mins', 's', 'sec', 'secs', 'second', or 'seconds' as units."
    );
  }

  const value = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();

  let seconds = 0;

  switch (unit) {
    case 'seconds':
    case 'second':
    case 'secs':
    case 'sec':
    case 's':
      seconds = value;
      break;
    case 'hours':
    case 'hour':
    case 'h':
      seconds = value * 3600; // 60 * 60
      break;
    case 'days':
    case 'day':
    case 'd':
      seconds = value * 86400; // 24 * 60 * 60
      break;
    case 'mins':
    case 'min':
    case 'm':
      seconds = value * 60;
      break;
    default:
      throw new Error('Unsupported time unit. Please use a recognized unit.');
  }

  return {
    seconds,
    milliseconds: seconds * 1000,
  };
};

const NESTED_BODY_KEY_PATTERN = /^[^.[\]]+(?:\.[^.[\]]+|\[\d+\])*$/;
const NESTED_BODY_KEY_SEGMENT = /([^.[\]]+)|\[(\d+)\]/g;
const UNSAFE_BODY_KEY_SEGMENTS = new Set(['constructor', '__proto__', 'prototype']);
const MAX_UNFLATTEN_ARRAY_INDEX = 1000;

/**
 * Splits "documents[0].documentType" into ['documents', 0, 'documentType'].
 * Returns null for plain keys and for keys that can't be expanded safely
 * (malformed, prototype-polluting segments, or oversized array indices).
 */
const parseNestedBodyKey = (key: string): (string | number)[] | null => {
  if (!NESTED_BODY_KEY_PATTERN.test(key) || (!key.includes('.') && !key.includes('['))) {
    return null;
  }

  const segments: (string | number)[] = [];
  for (const [, name, index] of key.matchAll(NESTED_BODY_KEY_SEGMENT)) {
    if (name !== undefined) {
      if (UNSAFE_BODY_KEY_SEGMENTS.has(name)) return null;
      segments.push(name);
    } else {
      const arrayIndex = Number(index);
      if (arrayIndex > MAX_UNFLATTEN_ARRAY_INDEX) return null;
      segments.push(arrayIndex);
    }
  }
  return segments;
};

/**
 * Expands flat FormData keys into nested objects/arrays, preserving values as-is.
 * "address.city": "Toronto"            →  { address: { city: "Toronto" } }
 * "documents[0].documentType": "deed"  →  { documents: [{ documentType: "deed" }] }
 * Multer already nests pure-bracket keys ("a[0]", "a[0][b]"); this handles the
 * dot and mixed bracket+dot keys it leaves flat, merging into what multer built.
 */
const unflattenBody = (body: Record<string, any>): Record<string, any> => {
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(body)) {
    const segments = parseNestedBodyKey(key);
    if (!segments) {
      out[key] = value;
      continue;
    }
    let cur: Record<string | number, any> = out;
    for (let i = 0; i < segments.length - 1; i++) {
      const segment = segments[i];
      if (cur[segment] === null || typeof cur[segment] !== 'object') {
        cur[segment] = typeof segments[i + 1] === 'number' ? [] : {};
      }
      cur = cur[segment];
    }
    cur[segments[segments.length - 1]] = value;
  }
  return out;
};

/**
 * Middleware to parse stringified JSON, booleans, and numbers in req.body
 * Useful for multipart/form-data where nested fields are sent as strings
 */
export const parseJsonFields = (req: Request) => {
  if (!req.body || typeof req.body !== 'object') return req.body;

  const tryParse = (val: string) => {
    try {
      const parsed = JSON.parse(val);
      return typeof parsed === 'object' ? parsed : val;
    } catch {
      return val;
    }
  };

  const convertValue = (value: any): any => {
    if (value == null) return value;

    if (typeof value === 'string') {
      const trimmed = value.trim();

      if (
        (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
        (trimmed.startsWith('[') && trimmed.endsWith(']'))
      ) {
        return tryParse(trimmed);
      }

      if (trimmed.toLowerCase() === 'true') return true;
      if (trimmed.toLowerCase() === 'false') return false;

      return value;
    }

    if (Array.isArray(value)) return value.map(convertValue);
    if (typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, convertValue(v)]));
    }

    return value;
  };

  try {
    // 1. Unflatten dot-notation keys from FormData before type conversion
    req.body = unflattenBody(req.body);

    // 2. Convert string booleans, JSON strings, etc.
    req.body = convertValue(req.body);
  } catch (error) {
    console.error('Error in parseJsonFields middleware:', error);
  }

  return req.body;
};

export const getRequestDuration = (start: bigint): { durationInMs: number } => {
  const diff = process.hrtime.bigint() - start;
  const durationInMs = Number(diff) / 1000000;
  return { durationInMs };
};

export const buildDotNotation = (obj: any, prefix = ''): Record<string, any> => {
  const result: Record<string, any> = {};

  for (const [key, value] of Object.entries(obj)) {
    const newKey = prefix ? `${prefix}.${key}` : key;

    if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)) {
      // Recursively flatten nested objects
      Object.assign(result, buildDotNotation(value, newKey));
    } else {
      result[newKey] = value;
    }
  }

  return result;
};

export const getValueAtPath = (source: any, path: string): any =>
  path.split('.').reduce((current, key) => current?.[key], source);

export const hasValueAtPath = (source: any, path: string): boolean =>
  getValueAtPath(source, path) !== undefined;

export const setValueAtPath = (target: any, path: string, value: unknown): void => {
  const keys = path.split('.');
  const lastKey = keys.pop()!;
  const parent = keys.reduce((current, key) => {
    if (!current[key]) current[key] = {};
    return current[key];
  }, target);
  parent[lastKey] = value;
};

/**
 * Creates a MongoDB-safe update object using dot notation to prevent nested object overwrites
 * @param updateData - The object containing fields to update
 * @returns Safe MongoDB update object with dot notation for nested fields
 *
 * @example
 * // Input: { fees: { rentAmount: 1200 }, name: "New Property" }
 * // Output: { "fees.rentAmount": 1200, name: "New Property" }
 */
export const createSafeMongoUpdate = (updateData: Record<string, any>): Record<string, any> => {
  const result: Record<string, any> = {};

  for (const [key, value] of Object.entries(updateData)) {
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      !(value instanceof Date) &&
      !(value instanceof Types.ObjectId)
    ) {
      const dotNotated = buildDotNotation(value, key);
      Object.assign(result, dotNotated);
    } else {
      result[key] = value;
    }
  }

  return result;
};

export { MoneyUtils } from './money.utils';

export const determineTemplateType = (propertyType: string): string => {
  const typeMapping: Record<string, string> = {
    house: 'residential-single-family',
    townhouse: 'residential-single-family',
    apartment: 'residential-apartment',
    condominium: 'residential-apartment',
    commercial: 'commercial-office',
  };

  return typeMapping[propertyType] || 'residential-single-family';
};

/**
 * Builds the expected Stripe callback URLs for payment processor flows.
 * Single source of truth on the backend — validates URLs received from the frontend
 * match these patterns. Update here when frontend routes change.
 */
export const getPaymentProcessorUrls = (baseUrl: string, cuid: string) => ({
  kycReturnUrl: `${baseUrl}/client/${cuid}/account_settings/payment/success`,
  refreshUrl: `${baseUrl}/client/${cuid}/account_settings/payment/refresh`,
  accountUpdateReturnUrl: `${baseUrl}/client/${cuid}/account_settings?activeTab=payment`,
});

export const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Throws ForbiddenError if the requesting user is the tenant on the resource.
 * Prevents dual-role users (e.g. staff+tenant) from modifying records where
 * they are personally the tenant — a conflict-of-interest guard.
 *
 * @param requestingUserId - The User `_id` ObjectId as a string (from `currentuser.sub`)
 * @param tenantId - The lease/record `tenantId` field (User `_id` ObjectId or string)
 */
export function preventTenantConflict(
  requestingUserId: string,
  tenantId: Types.ObjectId | string | null | undefined,
  message = 'You cannot modify a record where you are the tenant.'
): void {
  if (tenantId && requestingUserId === tenantId.toString()) {
    throw new ForbiddenError({ message });
  }
}

/**
 * Extract the string ID from a field that may be a populated document or an ObjectId.
 */
export function toId(field: any): string {
  if (field && typeof field === 'object' && field._id) return field._id.toString();
  return field?.toString() ?? '';
}

/**
 * CSV imports send the user-confirmed "file header → field key" mapping as a
 * JSON string form field alongside the file. Routes that run validateRequest arrive here
 * already parsed (parseJsonFields), so accept both. Returns undefined when absent or malformed.
 */
export const parseColumnMappingField = (raw: unknown): Record<string, string> | undefined => {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return undefined;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const entries = Object.entries(parsed).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string'
  );
  return Object.fromEntries(entries);
};

/**
 * Yields every document matching the filter, reading one page at a time in _id order.
 * A DAO's list() caps each call (20 by default, 1000 max), so cron and bulk jobs that must
 * see every match use this. The _id cursor stays correct even when the caller updates
 * documents so they no longer match the filter.
 *
 * @param pageSize - Documents per query, at most 1000 (list()'s cap); larger values are
 * reduced to 1000 so a capped page is never mistaken for the last one.
 */
export async function* iterateInPages<T extends { _id: unknown }>(
  dao: { list(filter: any, opts?: any): Promise<{ items: T[] }> },
  filter: Record<string, any>,
  opts?: { projection?: string | Record<string, any>; populate?: any },
  pageSize: number = 200
): AsyncGenerator<T> {
  pageSize = Math.min(pageSize, 1000);
  let lastId: unknown;
  while (true) {
    const pageFilter = lastId ? { $and: [filter, { _id: { $gt: lastId } }] } : filter;
    const page = await dao.list(pageFilter, { ...opts, sort: { _id: 1 }, limit: pageSize });
    const items = page.items || [];
    yield* items;
    if (items.length < pageSize) return;
    lastId = items[items.length - 1]._id;
  }
}

/**
 * A tenant's saved Paystack card for one landlord (keyed by the landlord's subaccount code).
 * `paystackCards` is a Mongoose Map on a document, or a plain object on a lean result.
 */
export const readPaystackSavedCard = (
  cards: Map<string, IPaystackSavedCard> | Record<string, IPaystackSavedCard> | undefined | null,
  subaccountCode: string
): IPaystackSavedCard | undefined => {
  if (!cards) return undefined;
  return cards instanceof Map ? cards.get(subaccountCode) : cards[subaccountCode];
};

/** Estimated USD cost of one AI call, e.g. model 'claude-haiku-4-5-20251001' → 'claude-haiku-4-5' prices. */
export const estimateAICostUSD = (
  model: string,
  inputTokens: number,
  outputTokens: number
): number => {
  const modelWithoutDate = model.replace(/-\d{8}$/, '');
  const pricing = AI_MODEL_PRICING_PER_MTOK[modelWithoutDate] ?? AI_UNKNOWN_MODEL_PRICING_PER_MTOK;
  return (inputTokens / 1_000_000) * pricing.input + (outputTokens / 1_000_000) * pricing.output;
};
