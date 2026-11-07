/** The label on everything the host creates for a service. */
export const SERVICE_LABEL = 'shade-services.service'

/** A service's container and network share one name. */
export const containerName = (service: string) => `shade-svc-${service}`
export const networkName = (service: string) => `shade-svc-${service}`
