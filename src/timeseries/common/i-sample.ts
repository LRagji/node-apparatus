/**
 * Represents a single sample in the time series.
 */
export interface ISample {
    /**
     * The unique identifier for the tag associated with this sample.
     */
    tagId: bigint,
    /**
     * The timestamp of the sample.
     * Represented as a bigint in milliseconds since the Unix epoch.
     */
    time: bigint,
    /**
     * The value of the sample.
     */
    value: number,
    /**
     * Numeric metadata associated with the sample.
     * For best results keep this field as small as possible.
     */
    meta: number[]
}