'use strict';
// Ollama's own library (https://github.com/ollama/ollama-js), with what it lacks: a signal and a time limit
// for every request. By itself it cannot be stopped before the first word of an answer has arrived, which
// takes long on a computer without a graphics card.
const { Ollama } = require('ollama');

/** A client for one job. `signal` ends its requests, and so does `timeout` (ms). */
function client(endpoint, { signal, timeout, fetchImpl = fetch } = {}) {
  return new Ollama({
    host: endpoint,
    fetch: (url, options = {}) => {
      const signals = [options.signal, signal, timeout && AbortSignal.timeout(timeout)].filter(Boolean);
      return fetchImpl(url, { ...options, signal: signals.length ? AbortSignal.any(signals) : undefined });
    },
  });
}

/** Ollama means ":latest" where a name has no tag. */
const full = (name) => (name.includes(':') ? name : `${name}:latest`);

module.exports = { client, full };
