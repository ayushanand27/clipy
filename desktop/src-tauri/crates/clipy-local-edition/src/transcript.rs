//! Transcript pieces in the app's format: segments are `{startMs, endMs,
//! text}` JSON values, gaps are `"<start> ms: <why>"` lines.
//!
//! A gap that the user can fix in Settings ends with [`RETRY_HINT`]; such a
//! transcript is redone on Retry instead of being kept as finished.

use serde_json::{json, Value};

use crate::settings::LocalModelId;

/// Ends every gap that Settings can fix.
pub const RETRY_HINT: &str = "then Retry.";

pub const NOT_SET_UP_GAP: &str = "0 ms: No transcription is set up, so no transcript was made; the recorded audio is unchanged. Choose a model or add a key in Settings, then Retry.";
pub const NO_AUDIO_GAP: &str = "0 ms: No audio track captured.";
pub const NO_SPEECH_GAP: &str = "0 ms: No speech was detected; the recorded audio is unchanged.";

/// The chosen model is not downloaded. The take still completes.
pub fn model_missing_gap(model: LocalModelId) -> String {
    format!(
        "0 ms: The {} model is not downloaded yet, so no transcript was made; the recorded audio is unchanged. Download it in Settings, then Retry.",
        model.label()
    )
}

/// A keyed provider without a key. `message` comes from
/// `settings::stt_config` and already says to add it in Settings.
pub fn missing_key_gap(message: &str) -> String {
    let message = message.trim().trim_end_matches(RETRY_HINT).trim_end();
    let message = message.trim_end_matches(',').trim_end_matches('.');
    format!(
        "0 ms: {message}. No transcript was made; the recorded audio is unchanged. Fix it in Settings, {RETRY_HINT}"
    )
}

/// A stretch the engine or provider could not transcribe. Each line break
/// in `reason` (`\r\n`, `\n` or `\r`) becomes one space.
pub fn gap_line(start_ms: u64, end_ms: u64, reason: &str) -> String {
    let reason = reason.replace("\r\n", " ").replace(['\n', '\r'], " ");
    let reason = reason.trim().trim_end_matches('.');
    format!("{start_ms} ms: {reason} (until {end_ms} ms).")
}

/// Whether a transcript ended in a gap Settings can fix, so Retry should
/// transcribe again rather than keep it.
pub fn needs_retry(gaps: &[String]) -> bool {
    gaps.iter().any(|g| g.ends_with(RETRY_HINT))
}

/// Segments in the app's JSON shape, inside the recording: anything starting
/// at or after `duration_ms` is dropped, ends are clamped to it, and empty
/// text is skipped. A zero duration means unknown and clamps nothing.
pub fn segment_values<I>(segments: I, duration_ms: u64) -> Vec<Value>
where
    I: IntoIterator<Item = (u64, u64, String)>,
{
    segments
        .into_iter()
        .filter_map(|(start, end, text)| {
            let text = text.trim();
            if text.is_empty() || (duration_ms > 0 && start >= duration_ms) {
                return None;
            }
            let end = if duration_ms > 0 {
                end.min(duration_ms)
            } else {
                end
            };
            Some(json!({"startMs": start, "endMs": end.max(start), "text": text}))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retryable_gaps_are_recognised() {
        assert!(needs_retry(&[NOT_SET_UP_GAP.to_string()]));
        assert!(needs_retry(&[model_missing_gap(
            LocalModelId::Multilingual
        )]));
        let key = missing_key_gap("Deepgram needs an API key. Add it in Settings, then Retry.");
        assert_eq!(key, "0 ms: Deepgram needs an API key. Add it in Settings. No transcript was made; the recorded audio is unchanged. Fix it in Settings, then Retry.");
        assert!(needs_retry(&[key]));
        assert!(!needs_retry(&[
            NO_SPEECH_GAP.to_string(),
            NO_AUDIO_GAP.to_string()
        ]));
        assert!(!needs_retry(&[gap_line(0, 5, "piece failed")]));
        for line in [
            NOT_SET_UP_GAP.to_string(),
            model_missing_gap(LocalModelId::EnglishFast),
        ] {
            assert!(!line.contains('\u{2014}'));
        }
    }

    #[test]
    fn gap_lines_are_one_line() {
        assert_eq!(
            gap_line(1000, 2500, "Engine failed.\nagain"),
            "1000 ms: Engine failed. again (until 2500 ms)."
        );
    }

    #[test]
    fn gap_lines_with_windows_line_breaks_and_trailing_dots() {
        // A Windows line break is one break: one space, not two.
        assert_eq!(
            gap_line(1000, 2500, "Engine failed.\r\nagain"),
            "1000 ms: Engine failed. again (until 2500 ms)."
        );
        assert_eq!(
            gap_line(0, 10, "a\r\n\r\nb\rc\nd"),
            "0 ms: a  b c d (until 10 ms)."
        );
        // Every trailing dot goes, so the line ends in exactly one.
        for reason in [
            "Timed out",
            "Timed out.",
            "Timed out...",
            "Timed out...\r\n",
            "  Timed out.. \n",
        ] {
            assert_eq!(
                gap_line(0, 3000, reason),
                "0 ms: Timed out (until 3000 ms).",
                "{reason:?}"
            );
        }
        // Dots inside the reason stay.
        assert_eq!(
            gap_line(5, 6, "v1.2 failed."),
            "5 ms: v1.2 failed (until 6 ms)."
        );
        // Nothing but dots and breaks leaves an empty reason, still one line.
        assert_eq!(gap_line(0, 1, "...\r\n"), "0 ms:  (until 1 ms).");
    }

    #[test]
    fn missing_key_gaps_end_in_one_retry_hint() {
        let want = "0 ms: Groq needs an API key. Add it in Settings. No transcript was made; the recorded audio is unchanged. Fix it in Settings, then Retry.";
        for message in [
            "Groq needs an API key. Add it in Settings",
            "Groq needs an API key. Add it in Settings.",
            "Groq needs an API key. Add it in Settings,",
            "Groq needs an API key. Add it in Settings, then Retry.",
            "Groq needs an API key. Add it in Settings then Retry.",
            "Groq needs an API key. Add it in Settings, then Retry.\r\n",
            "  Groq needs an API key. Add it in Settings,  then Retry. ",
        ] {
            let gap = missing_key_gap(message);
            assert_eq!(gap, want, "{message:?}");
            assert_eq!(gap.matches(RETRY_HINT).count(), 1, "{message:?}");
            assert!(needs_retry(&[gap]));
        }
    }

    #[test]
    fn a_segment_ending_before_it_starts_ends_where_it_starts() {
        let values = segment_values(
            vec![
                (700, 300, "backwards".into()),
                (900, 0, "to zero".into()),
                (400, 400, "empty span".into()),
            ],
            1000,
        );
        assert_eq!(
            values,
            vec![
                json!({"startMs":700,"endMs":700,"text":"backwards"}),
                json!({"startMs":900,"endMs":900,"text":"to zero"}),
                json!({"startMs":400,"endMs":400,"text":"empty span"}),
            ]
        );
        // Unknown duration: still never ends before it starts.
        assert_eq!(
            segment_values(vec![(50, 10, "x".into())], 0),
            vec![json!({"startMs":50,"endMs":50,"text":"x"})]
        );
        // Backwards and past the end: dropped like any segment starting there.
        assert!(segment_values(vec![(1000, 200, "late".into())], 1000).is_empty());
        for (start, end) in [(0u64, 0u64), (3, 1), (999, 0), (10, 999_999)] {
            for value in segment_values(vec![(start, end, "t".into())], 1000) {
                let (s, e) = (
                    value["startMs"].as_u64().unwrap(),
                    value["endMs"].as_u64().unwrap(),
                );
                assert!(s <= e && e <= 1000, "{start}..{end} gave {value}");
            }
        }
    }

    #[test]
    fn segments_stay_inside_the_recording() {
        let values = segment_values(
            vec![
                (0, 900, " hello ".into()),
                (800, 1500, "tail".into()),
                (1000, 1200, "after".into()),
                (10, 20, "   ".into()),
            ],
            1000,
        );
        assert_eq!(
            values,
            vec![
                json!({"startMs":0,"endMs":900,"text":"hello"}),
                json!({"startMs":800,"endMs":1000,"text":"tail"}),
            ]
        );
        assert_eq!(segment_values(vec![(5, 9, "x".into())], 0).len(), 1);
    }
}
