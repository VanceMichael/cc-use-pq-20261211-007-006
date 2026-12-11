import {type Crop, type Measure, TESTS} from '../wire/examination.js';
import {type PolicyTable} from './policy.js';

export type Readings = Partial<Record<Measure, number>>;

export interface Limits {
  moisture: number;
  foreignMatter: number;
  damaged: number;
}

export interface Verdict {
  qualified: boolean;
  failed: Measure[];
  limits: Limits;
  policy: string;
}

// The values are for the fictional intake desk, not a regulatory standard.
const profiles = {
  wheat: {standard: {moisture: 1250, foreignMatter: 100, damaged: 800}, minimumMass: 450},
  rice: {standard: {moisture: 1450, foreignMatter: 100, damaged: 450}, minimumMass: 400},
  maize: {standard: {moisture: 1400, foreignMatter: 150, damaged: 500}, minimumMass: 500},
} as const;

export const LEGACY_POLICY_ID = 'desk-2026-A';

// The table used by fixtures that predate any sampling-timetable transition.
export const legacyPolicy: PolicyTable = {
  id: LEGACY_POLICY_ID,
  effectiveFrom: 0,
  limits: {
    wheat: {...profiles.wheat.standard},
    rice: {...profiles.rice.standard},
    maize: {...profiles.maize.standard},
  },
  minimumMass: {
    wheat: profiles.wheat.minimumMass,
    rice: profiles.rice.minimumMass,
    maize: profiles.maize.minimumMass,
  },
};

export type RequiredReadings = Record<Measure, number>;

export function missingMetrics(values: Readings): Measure[] {
  return TESTS.filter(metric => values[metric] === undefined);
}

export function requireMeasurements(values: Readings): RequiredReadings {
  const missing = missingMetrics(values);
  if (missing.length) {
    throw new Error('missing measurements: ' + missing.join(', '));
  }
  return {
    moisture: values.moisture!,
    foreignMatter: values.foreignMatter!,
    damaged: values.damaged!,
  };
}

export function minimumMass(crop: Crop): number {
  return profiles[crop].minimumMass;
}

export function minimumMassUnder(policy: PolicyTable, crop: Crop): number {
  return policy.minimumMass[crop];
}

export function determineVerdict(crop: Crop, values: RequiredReadings): Verdict {
  const limits = {...profiles[crop].standard};
  const failed = TESTS.filter(metric => values[metric] > limits[metric]);
  return {qualified: failed.length === 0, failed, limits, policy: LEGACY_POLICY_ID};
}

export function verdictUnder(policy: PolicyTable, crop: Crop, values: RequiredReadings): Verdict {
  const limits = {...policy.limits[crop]};
  const failed = TESTS.filter(metric => values[metric] > limits[metric]);
  return {qualified: failed.length === 0, failed, limits, policy: policy.id};
}
