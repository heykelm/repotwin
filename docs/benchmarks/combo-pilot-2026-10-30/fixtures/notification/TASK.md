Fix event notification fan-out: retries must not duplicate deliveries, but every intended recipient must still receive the event. Different events must remain independent.
