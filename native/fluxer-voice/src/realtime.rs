use std::fs;
use std::future::Future;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use tokio::runtime::{Builder, Runtime};
use tokio::task::JoinHandle;
use tokio::time::interval;

const PRIORITY: i32 = 1;
const WORKERS: usize = 2;
const CLOCK_TICK: Duration = Duration::from_millis(20);
const CLOCK_TICKS_PER_MINUTE: u32 = 3_000;
const CLOCK_LATE_US: u32 = 10_000;

struct ClockMinute {
    max_us: AtomicU32,
    late: AtomicU32,
}

static CLOCK: [ClockMinute; 2] = [const { ClockMinute { max_us: AtomicU32::new(0), late: AtomicU32::new(0) } }; 2];

fn raise(thread: i32) -> bool {
    let parameters = libc::sched_param { sched_priority: PRIORITY };
    unsafe { libc::sched_setscheduler(thread, libc::SCHED_RR | libc::SCHED_RESET_ON_FORK, &parameters) == 0 }
}

fn is_raised(thread: i32) -> bool {
    unsafe { libc::sched_getscheduler(thread) & !libc::SCHED_RESET_ON_FORK == libc::SCHED_RR }
}

pub fn spawn<F>(task: F) -> JoinHandle<F::Output>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    static RUNTIME: OnceLock<Runtime> = OnceLock::new();
    RUNTIME
        .get_or_init(|| {
            Builder::new_multi_thread()
                .worker_threads(WORKERS)
                .thread_name("fluxer-voice")
                .on_thread_start(|| {
                    raise(0);
                })
                .enable_all()
                .build()
                .expect("the audio runtime could not start")
        })
        .spawn(task)
}

async fn watch_clock() {
    let mut ticks = interval(CLOCK_TICK);
    let mut count = 0_u32;
    loop {
        let late_us = ticks.tick().await.elapsed().as_micros().min(u128::from(u32::MAX)) as u32;
        let minute = &CLOCK[(count / CLOCK_TICKS_PER_MINUTE % 2) as usize];
        if count % CLOCK_TICKS_PER_MINUTE == 0 {
            minute.max_us.store(0, Ordering::Relaxed);
            minute.late.store(0, Ordering::Relaxed);
        }
        minute.max_us.fetch_max(late_us, Ordering::Relaxed);
        if late_us > CLOCK_LATE_US {
            minute.late.fetch_add(1, Ordering::Relaxed);
        }
        count = count.wrapping_add(1);
    }
}

pub fn clock() -> (f64, u32) {
    static WATCH: OnceLock<()> = OnceLock::new();
    WATCH.get_or_init(|| {
        spawn(watch_clock());
    });
    let max = CLOCK.iter().map(|minute| minute.max_us.load(Ordering::Relaxed)).max().unwrap_or(0);
    let late = CLOCK.iter().map(|minute| minute.late.load(Ordering::Relaxed)).sum();
    (f64::from(max) / 1_000.0, late)
}

pub struct Raised {
    pub matching: u32,
    pub raised: u32,
}

pub fn raise_threads(prefixes: &[String]) -> Raised {
    let mut result = Raised { matching: 0, raised: 0 };
    let Ok(threads) = fs::read_dir("/proc/self/task") else { return result };
    for thread in threads.flatten() {
        let Some(id) = thread.file_name().to_str().and_then(|name| name.parse().ok()) else { continue };
        let Ok(name) = fs::read_to_string(thread.path().join("comm")) else { continue };
        if !prefixes.iter().any(|prefix| name.starts_with(prefix.as_str())) {
            continue;
        }
        result.matching += 1;
        if is_raised(id) || raise(id) {
            result.raised += 1;
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_named_threads_are_counted() {
        let (stop, wait) = std::sync::mpsc::channel::<()>();
        let thread = std::thread::Builder::new()
            .name("audio-under-test".into())
            .spawn(move || wait.recv())
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert_eq!(raise_threads(&["audio-under".into()]).matching, 1);
        assert_eq!(raise_threads(&["no-such-thread".into()]).matching, 0);
        drop(stop);
        let _ = thread.join();
    }
}
