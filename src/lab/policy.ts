import {FormatError} from '../wire/bytes.js';
import {CROPS, Crop, TESTS} from '../wire/examination.js';
import {legacyPolicy, type Limits} from './rules.js';

export interface PolicyTable {
  id: string;
  // Epoch day (days since 1970-01-01 UTC), inclusive. Selection always uses the
  // sampling evidence, never the day a frame happened to arrive at the desk.
  effectiveFrom: number;
  limits: Record<Crop, Limits>;
  minimumMass: Record<Crop, number>;
}

function checkDay(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new FormatError('policy-day', 'policy effective day is outside its encoded range');
  }
  return value;
}

function validate(table: PolicyTable): void {
  if (!table || typeof table.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.-]{0,31}$/.test(table.id)) {
    throw new FormatError('policy-id', 'a policy table needs a non-empty identifier of at most 32 characters');
  }
  checkDay(table.effectiveFrom);
  if (!table.limits || typeof table.limits !== 'object' || !table.minimumMass) {
    throw new FormatError('policy-table', 'policy table ' + table.id + ' is missing limits or mass values');
  }
  for (const crop of CROPS) {
    const limits = table.limits[crop];
    if (!limits) throw new FormatError('policy-table', 'policy table ' + table.id + ' lacks limits for ' + crop);
    for (const metric of TESTS) {
      const bound = limits[metric];
      if (!Number.isSafeInteger(bound) || bound < 0 || bound > 10000) {
        throw new FormatError('policy-table', 'policy table ' + table.id + ' has an invalid ' + metric + ' limit');
      }
    }
    const mass = table.minimumMass[crop];
    if (!Number.isSafeInteger(mass) || mass < 50 || mass > 20000) {
      throw new FormatError('policy-table', 'policy table ' + table.id + ' has an invalid minimum mass');
    }
  }
}

/**
 * Immutable timetable of qualification policies. Appending a later table returns
 * a new book; verdicts and receipts already issued keep the table they pinned.
 */
export class PolicyBook {
  private constructor(private readonly tables: readonly PolicyTable[]) {}

  static create(tables: readonly PolicyTable[]): PolicyBook {
    if (!tables.length) throw new FormatError('policy-book', 'a policy book must contain at least one table');
    const sorted = [...tables].sort((a, b) => a.effectiveFrom - b.effectiveFrom);
    const ids = new Set<string>();
    const days = new Set<number>();
    for (const table of sorted) {
      validate(table);
      if (ids.has(table.id)) throw new FormatError('policy-book', 'duplicate policy id ' + table.id);
      if (days.has(table.effectiveFrom)) {
        throw new FormatError('policy-book', 'two policy tables start on day ' + table.effectiveFrom);
      }
      ids.add(table.id);
      days.add(table.effectiveFrom);
    }
    return new PolicyBook(sorted.map(table => structuredClone(table)));
  }

  static restore(tables: readonly PolicyTable[]): PolicyBook {
    return PolicyBook.create(tables);
  }

  get size(): number {
    return this.tables.length;
  }

  ids(): string[] {
    return this.tables.map(table => table.id);
  }

  snapshot(): PolicyTable[] {
    return this.tables.map(table => structuredClone(table));
  }

  effectiveOn(dayValue: number): PolicyTable {
    checkDay(dayValue);
    let chosen: PolicyTable | undefined;
    for (const table of this.tables) {
      if (table.effectiveFrom <= dayValue) chosen = table;
      else break;
    }
    if (!chosen) {
      throw new FormatError('policy-gap', 'no policy table covers sampling day ' + dayValue);
    }
    return structuredClone(chosen);
  }

  /**
   * Rounds from legacy fixtures carry no sampling mark. When only one table is
   * in force the policy is unambiguous; with several tables the desk must hold
   * the round for supplementary review instead of guessing from arrival time.
   */
  unambiguousTable(): PolicyTable | undefined {
    return this.tables.length === 1 ? structuredClone(this.tables[0]!) : undefined;
  }

  withTable(table: PolicyTable): PolicyBook {
    if (this.tables.some(existing => existing.id === table.id)) {
      throw new FormatError('policy-book', 'policy id ' + table.id + ' is already frozen in this book');
    }
    return PolicyBook.create([...this.tables, table]);
  }
}

const MS_PER_DAY = 86_400_000;

export function isoDay(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new FormatError('policy-day', 'sampling day must use YYYY-MM-DD');
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (date.toISOString().slice(0, 10) !== value) {
    throw new FormatError('policy-day', 'sampling day ' + value + ' is not a calendar date');
  }
  return Math.floor(date.getTime() / MS_PER_DAY);
}

export function dayISO(dayValue: number): string {
  return new Date(checkDay(dayValue) * MS_PER_DAY).toISOString().slice(0, 10);
}

// Single-table book for ledgers that have never crossed a timetable transition.
export function legacyBook(): PolicyBook {
  return PolicyBook.create([legacyPolicy]);
}
