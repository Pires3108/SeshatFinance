import {
  idWindow,
  instant,
  type ExportSetReader,
} from '../exports/export-query.js';

const userProfile: ExportSetReader = async (client, query) => {
  const rows = await client.userProfile.findMany({
    take: query.limit,
    where: { AND: [{ id: query.ownerId }, { id: idWindow(query) }] },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.id,
    values: {
      created_at: instant(row.createdAt),
      display_name: row.displayName,
      locale: row.locale,
      presentation_currency: row.presentationCurrency,
      refund_presentation: row.refundPresentation,
      time_zone: row.timeZone,
      updated_at: instant(row.updatedAt),
    },
  }));
};

const timeZoneChanges: ExportSetReader = async (client, query) => {
  const rows = await client.userTimeZoneChange.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: { id: idWindow(query), ownerId: query.ownerId },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: {
      affected_transactions: row.affectedTransactions,
      changed_at: instant(row.changedAt),
      id: row.id,
      new_time_zone: row.newTimeZone,
      previous_time_zone: row.previousTimeZone,
      scope: row.scope,
    },
  }));
};

const holidaySettings: ExportSetReader = async (client, query) => {
  const rows = await client.userHolidaySettings.findMany({
    take: query.limit,
    where: { AND: [{ ownerId: query.ownerId }, { ownerId: idWindow(query) }] },
  });
  return rows.map((row) => ({
    key: row.ownerId,
    ownerId: row.ownerId,
    values: {
      municipality_code: row.municipalityCode,
      state_code: row.stateCode,
      updated_at: instant(row.updatedAt),
    },
  }));
};

const declaredHolidays: ExportSetReader = async (client, query) => {
  const rows = await client.userDeclaredHoliday.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: { id: idWindow(query), ownerId: query.ownerId },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: {
      created_at: instant(row.createdAt),
      day: row.day,
      id: row.id,
      month: row.month,
      name: row.name,
      year: row.year,
    },
  }));
};

export const userExportReaders = {
  declared_holidays: declaredHolidays,
  holiday_settings: holidaySettings,
  time_zone_changes: timeZoneChanges,
  user_profile: userProfile,
};
