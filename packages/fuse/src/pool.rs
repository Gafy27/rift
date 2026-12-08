use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};

// A small worker pool, so a slow download or upload never blocks `ls` on the session thread.

type Job = Box<dyn FnOnce() + Send>;

struct Pending {
    count: Mutex<usize>,
    idle: Condvar,
}

pub struct Pool {
    sender: Mutex<Option<Sender<Job>>>,
    pending: Arc<Pending>,
    workers: Mutex<Vec<JoinHandle<()>>>,
}

impl Pool {
    pub fn new(size: usize) -> Pool {
        let (sender, receiver) = channel::<Job>();
        let receiver: Arc<Mutex<Receiver<Job>>> = Arc::new(Mutex::new(receiver));
        let pending = Arc::new(Pending { count: Mutex::new(0), idle: Condvar::new() });
        let workers = (0..size)
            .map(|_| {
                let receiver = receiver.clone();
                let pending = pending.clone();
                thread::spawn(move || loop {
                    let job = match receiver.lock() {
                        Ok(rx) => rx.recv(),
                        Err(_) => return,
                    };
                    let Ok(job) = job else { return };
                    // A panic in one job must not take a worker away.
                    let _ = catch_unwind(AssertUnwindSafe(job));
                    if let Ok(mut count) = pending.count.lock() {
                        *count -= 1;
                        pending.idle.notify_all();
                    }
                })
            })
            .collect();
        Pool { sender: Mutex::new(Some(sender)), pending, workers: Mutex::new(workers) }
    }

    pub fn run(&self, job: impl FnOnce() + Send + 'static) {
        if let Ok(mut count) = self.pending.count.lock() {
            *count += 1;
        }
        let sent = self.sender.lock().ok().and_then(|s| s.as_ref().map(|tx| tx.send(Box::new(job)).is_ok())).unwrap_or(false);
        if !sent {
            if let Ok(mut count) = self.pending.count.lock() {
                *count -= 1;
            }
        }
    }

    // Blocks until every queued job has finished.
    pub fn wait_idle(&self) {
        let Ok(mut count) = self.pending.count.lock() else { return };
        while *count > 0 {
            count = match self.pending.idle.wait(count) {
                Ok(c) => c,
                Err(_) => return,
            };
        }
    }

    pub fn shutdown(&self) {
        self.wait_idle();
        if let Ok(mut sender) = self.sender.lock() {
            sender.take();
        }
        if let Ok(mut workers) = self.workers.lock() {
            for worker in workers.drain(..) {
                let _ = worker.join();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn wait_idle_returns_after_every_job() {
        let pool = Pool::new(2);
        let done = Arc::new(AtomicUsize::new(0));
        for _ in 0..8 {
            let done = done.clone();
            pool.run(move || {
                thread::sleep(std::time::Duration::from_millis(5));
                done.fetch_add(1, Ordering::SeqCst);
            });
        }
        pool.wait_idle();
        assert_eq!(done.load(Ordering::SeqCst), 8);
    }

    #[test]
    fn a_panicking_job_does_not_stop_the_pool() {
        let pool = Pool::new(1);
        pool.run(|| panic!("boom"));
        let done = Arc::new(AtomicUsize::new(0));
        let again = done.clone();
        pool.run(move || {
            again.fetch_add(1, Ordering::SeqCst);
        });
        pool.wait_idle();
        assert_eq!(done.load(Ordering::SeqCst), 1);
    }
}
