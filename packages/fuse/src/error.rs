use std::fmt;
use std::io;

#[derive(Debug)]
pub enum Error {
    Api { status: u16, code: String, message: String, staged: Vec<String> },
    Net(String),
    Io(io::Error),
    Resync,
    Denied(String),
    Other(String),
}

pub type Result<T> = std::result::Result<T, Error>;

const STATUS_PRECONDITION: u16 = 412;
const STATUS_NOT_FOUND: u16 = 404;
const STATUS_SERVER_ERROR: u16 = 500;
const STATUS_RATE_LIMITED: u16 = 429;
const CODE_FOREIGN_STAGED: &str = "foreign_staged";

impl Error {
    pub fn other(message: impl Into<String>) -> Error {
        Error::Other(message.into())
    }

    pub fn is_precondition(&self) -> bool {
        matches!(self, Error::Api { status, .. } if *status == STATUS_PRECONDITION)
    }

    pub fn is_not_found(&self) -> bool {
        matches!(self, Error::Api { status, .. } if *status == STATUS_NOT_FOUND)
    }

    // The staged paths a refused commit names, when the refusal is foreign_staged.
    pub fn foreign_staged(&self) -> Option<&[String]> {
        match self {
            Error::Api { code, staged, .. } if code == CODE_FOREIGN_STAGED => Some(staged),
            _ => None,
        }
    }

    // A failure that a later try may fix: no network, a server fault, or throttling. A refusal is not transient.
    pub fn is_transient(&self) -> bool {
        match self {
            Error::Net(_) | Error::Io(_) => true,
            Error::Api { status, .. } => *status >= STATUS_SERVER_ERROR || *status == STATUS_RATE_LIMITED,
            Error::Resync | Error::Denied(_) | Error::Other(_) => false,
        }
    }

    pub fn errno(&self) -> i32 {
        match self {
            Error::Denied(_) => libc::EACCES,
            Error::Io(e) => e.raw_os_error().unwrap_or(libc::EIO),
            Error::Api { status, .. } if *status == STATUS_NOT_FOUND => libc::ENOENT,
            _ => libc::EIO,
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Api { status, code, message, .. } => write!(f, "{message} ({code}, HTTP {status})"),
            Error::Net(m) | Error::Denied(m) | Error::Other(m) => f.write_str(m),
            Error::Io(e) => write!(f, "{e}"),
            Error::Resync => f.write_str("the branch moved too far for a diff; relisting"),
        }
    }
}

impl std::error::Error for Error {}

impl From<io::Error> for Error {
    fn from(e: io::Error) -> Error {
        Error::Io(e)
    }
}
