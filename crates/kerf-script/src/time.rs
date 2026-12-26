// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! UTC calendar fields of a time in ms.

/// (year, month 1-12, day 1-31) of a day counted from 1970-01-01.
pub fn civil(days: i64) -> (i64, u32, u32) {
    // H. Hinnant's days_from_civil inverse
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

pub const DAY_MS: i64 = 86_400_000;
pub const HOUR_MS: i64 = 3_600_000;

pub fn day_number(ms: i64) -> i64 {
    ms.div_euclid(DAY_MS)
}

/// 1 = Monday ... 7 = Sunday
pub fn weekday(ms: i64) -> u32 {
    // 1970-01-01 was a Thursday
    ((day_number(ms) + 3).rem_euclid(7) + 1) as u32
}

pub fn hour(ms: i64) -> u32 {
    (ms.rem_euclid(DAY_MS) / HOUR_MS) as u32
}

pub fn minute(ms: i64) -> u32 {
    (ms.rem_euclid(HOUR_MS) / 60_000) as u32
}

/// `2026-11-29T15:04:05Z`
pub fn iso(ms: i64) -> String {
    let (y, mo, d) = civil(day_number(ms));
    let secs = ms.rem_euclid(DAY_MS) / 1000;
    format!(
        "{y:04}-{mo:02}-{d:02}T{:02}:{:02}:{:02}Z",
        secs / 3600,
        secs / 60 % 60,
        secs % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calendar_fields() {
        // 2026-11-29 is a Sunday
        let ms = 1_795_957_445_000; // 2026-11-29T13:04:05Z
        assert_eq!(iso(ms), "2026-11-29T13:04:05Z");
        assert_eq!(weekday(ms), 7);
        assert_eq!(hour(ms), 13);
        assert_eq!(minute(ms), 4);
        assert_eq!(civil(0), (1970, 1, 1));
        assert_eq!(weekday(0), 4);
        assert_eq!(civil(day_number(951_782_400_000)), (2000, 2, 29));
        assert_eq!(iso(-1), "1969-12-31T23:59:59Z");
    }
}
