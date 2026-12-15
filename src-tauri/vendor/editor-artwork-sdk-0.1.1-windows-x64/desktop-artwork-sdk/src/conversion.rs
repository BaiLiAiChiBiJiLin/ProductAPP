use std::{
    fs::File,
    io::{Read, Seek, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};

use serde::Deserialize;
use wait_timeout::ChildExt;

use crate::{ArtworkError, MAX_CONVERTED_BYTES, MAX_INPUT_BYTES, optimization::Png};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArtworkFormat {
    Png,
    Jpeg,
    Webp,
    Psd,
    Pdf,
    Ai,
}

impl ArtworkFormat {
    pub fn from_path(path: impl AsRef<Path>) -> Result<Self, ArtworkError> {
        match path
            .as_ref()
            .extension()
            .and_then(|value| value.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("png") => Ok(Self::Png),
            Some("jpg" | "jpeg") => Ok(Self::Jpeg),
            Some("webp") => Ok(Self::Webp),
            Some("psd") => Ok(Self::Psd),
            Some("pdf") => Ok(Self::Pdf),
            Some("ai") => Ok(Self::Ai),
            _ => Err(ArtworkError::UnsupportedFormat),
        }
    }

    fn worker_argument(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpeg",
            Self::Webp => "webp",
            Self::Psd => "psd",
            Self::Pdf => "pdf",
            Self::Ai => "ai",
        }
    }
}

/// Validated PNG awaiting the optimization stage.
#[derive(Debug)]
pub struct NormalizedPng {
    pub(crate) bytes: Vec<u8>,
    pub(crate) dimensions: (u32, u32),
}

/// Location of the bundled local image/document converter executable.
#[derive(Debug, Clone)]
pub struct Converter {
    executable: PathBuf,
    timeout: Duration,
}

impl Converter {
    pub fn new(executable: impl Into<PathBuf>) -> Self {
        Self {
            executable: executable.into(),
            timeout: Duration::from_secs(300),
        }
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub fn normalize_path(&self, path: impl AsRef<Path>) -> Result<NormalizedPng, ArtworkError> {
        let path = path.as_ref();
        let format = ArtworkFormat::from_path(path)?;
        let file = File::open(path)?;
        let mut bytes = Vec::new();
        file.take(MAX_INPUT_BYTES as u64 + 1)
            .read_to_end(&mut bytes)?;
        self.normalize(bytes, format)
    }

    pub fn normalize(
        &self,
        bytes: Vec<u8>,
        format: ArtworkFormat,
    ) -> Result<NormalizedPng, ArtworkError> {
        if bytes.is_empty() || bytes.len() > MAX_INPUT_BYTES {
            return Err(ArtworkError::InputSize);
        }
        let bytes = if format == ArtworkFormat::Png {
            bytes
        } else {
            self.run_worker(&bytes, format)?
        };
        let dimensions = Png::parse(&bytes)?.dimensions;
        if format != ArtworkFormat::Png {
            let mut info = png::Decoder::new(std::io::Cursor::new(&bytes))
                .read_info()
                .map_err(|_| ArtworkError::ConverterResponse)?;
            info.finish().map_err(|_| ArtworkError::ConverterResponse)?;
        }
        Ok(NormalizedPng { bytes, dimensions })
    }

    fn run_worker(&self, bytes: &[u8], format: ArtworkFormat) -> Result<Vec<u8>, ArtworkError> {
        // Use temporary handles so large stdin/stdout transfers cannot fill an IPC pipe.
        let mut input = tempfile::tempfile()?;
        input.write_all(bytes)?;
        input.rewind()?;
        let mut output = tempfile::tempfile()?;
        let mut command = Command::new(&self.executable);
        command
            .args(["--format", format.worker_argument()])
            .stdin(Stdio::from(input))
            .stdout(Stdio::from(output.try_clone()?))
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = command.spawn()?;
        let status = match child.wait_timeout(self.timeout) {
            Ok(Some(status)) => status,
            outcome => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(outcome
                    .err()
                    .map_or(ArtworkError::Timeout, ArtworkError::Io));
            }
        };
        output.rewind()?;
        const MAX_HEADER: usize = 4096;
        let mut response = Vec::new();
        output
            .take((MAX_CONVERTED_BYTES + MAX_HEADER + 1) as u64)
            .read_to_end(&mut response)?;
        let newline = response
            .iter()
            .take(MAX_HEADER)
            .position(|&byte| byte == b'\n')
            .ok_or(ArtworkError::ConverterResponse)?;
        let header: WorkerReply = serde_json::from_slice(&response[..newline])
            .map_err(|_| ArtworkError::ConverterResponse)?;
        match header {
            WorkerReply::Error { code, error } if !status.success() => {
                Err(ArtworkError::Converter {
                    code,
                    message: error,
                })
            }
            WorkerReply::Success { width, height } if status.success() => {
                let png = response.split_off(newline + 1);
                if png.len() > MAX_CONVERTED_BYTES
                    || Png::parse(&png)?.dimensions != (width, height)
                {
                    return Err(ArtworkError::ConverterResponse);
                }
                Ok(png)
            }
            _ => Err(ArtworkError::ConverterResponse),
        }
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum WorkerReply {
    Error { code: String, error: String },
    Success { width: u32, height: u32 },
}
