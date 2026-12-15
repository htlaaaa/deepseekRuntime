export class PlatformError extends Error {
  constructor(code, message, status = 400, details) {
    super(message)
    this.name = 'PlatformError'
    this.code = code
    this.status = status
    this.details = details
  }
}

export class EngineError extends Error {
  constructor(code, message, status = 500, details) {
    super(message)
    this.name = 'EngineError'
    this.code = code
    this.status = status
    this.details = details
  }
}

export function errorBody(error) {
  const status = Number(error?.status) || 500
  const code = error?.code || (status === 500 ? 'INTERNAL_ERROR' : 'REQUEST_FAILED')
  const message = status >= 500 && !error?.code
    ? 'internal server error'
    : String(error?.message ?? 'request failed')
  return {
    status,
    body: {
      error: {
        code,
        message,
        ...(error?.details === undefined ? {} : { details: error.details }),
      },
    },
  }
}
