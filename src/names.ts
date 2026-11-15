/** The label on everything the host creates for a program. */
export const PROGRAM_LABEL = 'shade-programs.program'

/** A program's container and network share one name. */
export const containerName = (program: string) => `shade-prog-${program}`
export const networkName = (program: string) => `shade-prog-${program}`
