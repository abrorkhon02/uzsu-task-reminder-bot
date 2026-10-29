import { describe, expect, it } from 'vitest';
import {
  addDays,
  berlinDate,
  berlinInstant,
  formatDayMonth,
  berlinMinutesOfDay,
  daysBetween,
  formatDueDate,
  isIsoDate,
  berlinTime,
  isQuietHour,
  isRunDue,
  reminderKindFor,
} from '../../src/domain/dates';

describe('berlinDate', () => {
  it('uses the Berlin calendar day, not the UTC day', () => {
    // 22:30 UTC on 24 October is 00:30 on 25 October in Berlin (CEST).
    expect(berlinDate(new Date('2026-10-24T22:30:00Z'))).toBe('2026-10-25');
    expect(berlinDate(new Date('2026-10-24T21:59:00Z'))).toBe('2026-10-24');
    // In winter the offset is one hour.
    expect(berlinDate(new Date('2026-12-31T23:30:00Z'))).toBe('2027-01-01');
    expect(berlinDate(new Date('2026-12-31T22:59:00Z'))).toBe('2026-12-31');
  });

  it('reads 09:00 in Berlin as 07:00 UTC in summer and 08:00 UTC in winter', () => {
    expect(berlinMinutesOfDay(new Date('2026-07-15T07:00:00Z'))).toBe(9 * 60);
    expect(berlinMinutesOfDay(new Date('2026-12-15T08:00:00Z'))).toBe(9 * 60);
    expect(berlinMinutesOfDay(new Date('2026-12-15T07:59:00Z'))).toBe(8 * 60 + 59);
  });
});

describe('calendar arithmetic', () => {
  it('counts days across month ends and leap years', () => {
    expect(daysBetween('2026-10-30', '2026-11-02')).toBe(3);
    expect(daysBetween('2026-02-25', '2026-02-28')).toBe(3);
    expect(daysBetween('2026-02-26', '2026-03-01')).toBe(3);
    expect(daysBetween('2028-02-26', '2028-02-29')).toBe(3);
    expect(daysBetween('2028-02-27', '2028-03-01')).toBe(3);
    expect(daysBetween('2026-12-30', '2027-01-02')).toBe(3);
    expect(daysBetween('2026-11-02', '2026-10-30')).toBe(-3);
  });

  it('adds days', () => {
    expect(addDays('2026-10-31', 1)).toBe('2026-11-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2028-03-01', -1)).toBe('2028-02-29');
  });

  it('recognises only real calendar dates', () => {
    expect(isIsoDate('2026-10-28')).toBe(true);
    expect(isIsoDate('2026-02-30')).toBe(false);
    expect(isIsoDate('2026-13-01')).toBe(false);
    expect(isIsoDate('28.10.2026')).toBe(false);
    expect(isIsoDate(20261028)).toBe(false);
  });
});

describe('reminderKindFor', () => {
  it('is BEFORE three days ahead, DUE on the day and OVERDUE the day after, and nothing else', () => {
    const days = ['2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12'];
    expect(days.map((today) => reminderKindFor(today, '2026-11-09'))).toEqual([
      null,
      'BEFORE',
      null,
      null,
      'DUE',
      'OVERDUE',
      null,
      null,
    ]);
  });

  it('handles a due date at the end of a month', () => {
    expect(reminderKindFor('2026-10-28', '2026-10-31')).toBe('BEFORE');
    expect(reminderKindFor('2026-10-31', '2026-10-31')).toBe('DUE');
    expect(reminderKindFor('2026-11-01', '2026-10-31')).toBe('OVERDUE');
    expect(reminderKindFor('2026-11-02', '2026-10-31')).toBeNull();
    expect(reminderKindFor('2026-02-25', '2026-02-28')).toBe('BEFORE');
    expect(reminderKindFor('2026-03-01', '2026-02-28')).toBe('OVERDUE');
    expect(reminderKindFor('2028-02-26', '2028-02-29')).toBe('BEFORE');
    expect(reminderKindFor('2028-03-01', '2028-02-29')).toBe('OVERDUE');
    expect(reminderKindFor('2026-12-29', '2027-01-01')).toBe('BEFORE');
  });

  describe('in a daylight-saving change week', () => {
    // Europe/Berlin leaves summer time on Sunday 25 October 2026 (a 25 hour day)
    // and enters it on Sunday 29 March 2026 (a 23 hour day).
    it('counts the 25 hour day as one day', () => {
      const run = (iso: string) => berlinDate(new Date(iso));
      // The 09:00 runs of 22 to 29 October: CEST until the 24th, CET from the 25th.
      const mornings = [
        '2026-10-22T07:00:00Z',
        '2026-10-23T07:00:00Z',
        '2026-10-24T07:00:00Z',
        '2026-10-25T08:00:00Z',
        '2026-10-26T08:00:00Z',
        '2026-10-27T08:00:00Z',
        '2026-10-28T08:00:00Z',
        '2026-10-29T08:00:00Z',
      ].map(run);
      expect(mornings).toEqual([
        '2026-10-22',
        '2026-10-23',
        '2026-10-24',
        '2026-10-25',
        '2026-10-26',
        '2026-10-27',
        '2026-10-28',
        '2026-10-29',
      ]);
      // An issue due Sunday 25 October: BEFORE on the 22nd, DUE on the 25th, OVERDUE on the 26th.
      expect(mornings.map((day) => reminderKindFor(day, '2026-10-25'))).toEqual([
        'BEFORE',
        null,
        null,
        'DUE',
        'OVERDUE',
        null,
        null,
        null,
      ]);
      // An issue due Wednesday 28 October, three days after the change.
      expect(reminderKindFor(mornings[3]!, '2026-10-28')).toBe('BEFORE');
    });

    it('counts the 23 hour day as one day', () => {
      const mornings = ['2026-03-26T08:00:00Z', '2026-03-27T08:00:00Z', '2026-03-28T08:00:00Z', '2026-03-29T07:00:00Z', '2026-03-30T07:00:00Z'].map(
        (iso) => berlinDate(new Date(iso)),
      );
      expect(mornings).toEqual(['2026-03-26', '2026-03-27', '2026-03-28', '2026-03-29', '2026-03-30']);
      expect(mornings.map((day) => reminderKindFor(day, '2026-03-29'))).toEqual(['BEFORE', null, null, 'DUE', 'OVERDUE']);
    });
  });
});

describe('formatDueDate', () => {
  it('writes the weekday, day and month', () => {
    expect(formatDueDate('2025-10-31')).toBe('Fri 31 Oct');
    expect(formatDueDate('2026-10-28')).toBe('Wed 28 Oct');
    expect(formatDueDate('2026-03-01')).toBe('Sun 1 Mar');
    expect(formatDueDate('2028-02-29')).toBe('Tue 29 Feb');
  });
});

describe('isRunDue', () => {
  const winter = (hhmm: string) => new Date(`2026-11-10T${hhmm}:00Z`); // CET: 08:00Z is 09:00 in Berlin

  it('is not due before the reminder hour in Berlin', () => {
    expect(isRunDue(winter('07:59'), 9, null)).toBe(false);
  });

  it('is due from the reminder hour on when no run has completed', () => {
    expect(isRunDue(winter('08:00'), 9, null)).toBe(true);
    expect(isRunDue(winter('17:30'), 9, '2026-11-09')).toBe(true);
  });

  it('is not due again once today has completed', () => {
    expect(isRunDue(winter('08:00'), 9, '2026-11-10')).toBe(false);
    expect(isRunDue(winter('21:00'), 9, '2026-11-10')).toBe(false);
  });

  it('follows summer time: 09:00 in Berlin is 07:00 UTC', () => {
    expect(isRunDue(new Date('2026-07-15T06:59:00Z'), 9, null)).toBe(false);
    expect(isRunDue(new Date('2026-07-15T07:00:00Z'), 9, null)).toBe(true);
  });

  it('uses the configured hour', () => {
    expect(isRunDue(winter('08:59'), 10, null)).toBe(false);
    expect(isRunDue(winter('09:00'), 10, null)).toBe(true);
  });
});

describe('berlinTime', () => {
  it('is the Berlin wall clock, in winter and in summer', () => {
    expect(berlinTime(new Date('2026-12-15T08:05:00Z'))).toBe('09:05');
    expect(berlinTime(new Date('2026-07-15T07:05:00Z'))).toBe('09:05');
    expect(berlinTime(new Date('2026-12-15T23:30:00Z'))).toBe('00:30');
  });
});

describe('isQuietHour', () => {
  it.each([
    ['2026-12-15T20:59:00Z', false, '21:59 CET'],
    ['2026-12-15T21:00:00Z', true, '22:00 CET'],
    ['2026-12-15T23:30:00Z', true, '00:30 CET'],
    ['2026-12-16T06:59:00Z', true, '07:59 CET'],
    ['2026-12-16T07:00:00Z', false, '08:00 CET'],
    ['2026-07-15T19:59:00Z', false, '21:59 CEST'],
    ['2026-07-15T20:00:00Z', true, '22:00 CEST'],
    ['2026-07-16T05:59:00Z', true, '07:59 CEST'],
    ['2026-07-16T06:00:00Z', false, '08:00 CEST'],
    // The 25 hour day of 25 October 2026: the night is one hour longer, the clock hours still decide.
    ['2026-10-25T06:59:00Z', true, '07:59 CET'],
    ['2026-10-25T07:00:00Z', false, '08:00 CET'],
    ['2026-10-24T19:59:00Z', false, '21:59 CEST'],
    ['2026-10-24T20:00:00Z', true, '22:00 CEST'],
  ])('%s is quiet: %s (%s)', (iso, quiet) => {
    expect(isQuietHour(new Date(iso))).toBe(quiet);
  });
});

describe('berlinInstant', () => {
  it('is the instant the Berlin clock shows the hour on the date, in winter and summer time', () => {
    expect(berlinInstant('2026-11-04', 9).toISOString()).toBe('2026-11-04T08:00:00.000Z');
    expect(berlinInstant('2026-07-15', 9).toISOString()).toBe('2026-07-15T07:00:00.000Z');
    // The day summer time ends (25 October 2026): 09:00 is already CET.
    expect(berlinInstant('2026-10-25', 9).toISOString()).toBe('2026-10-25T08:00:00.000Z');
    // The day it starts (29 March 2026): 09:00 is CEST.
    expect(berlinInstant('2026-03-29', 9).toISOString()).toBe('2026-03-29T07:00:00.000Z');
    expect(berlinTime(berlinInstant('2026-11-04', 23))).toBe('23:00');
    expect(berlinTime(berlinInstant('2026-08-01', 0))).toBe('00:00');
  });
});

describe('formatDayMonth', () => {
  it('writes day and month only', () => {
    expect(formatDayMonth('2026-10-31')).toBe('31 Oct');
    expect(formatDayMonth('2026-11-05')).toBe('5 Nov');
  });
});
