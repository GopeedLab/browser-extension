// Use the same file counts and size layout for complete and paged resources.
export function FileSelectionStats({
  label,
  count,
  total,
  size
}: {
  label: string
  count: number
  total?: number
  size?: string
}) {
  return (
    <div className="summary" aria-live="polite">
      <span>
        {label} <b>{count}</b>
        {total !== undefined && " / " + total}
      </span>
      {size && <span className="total-size">{size}</span>}
    </div>
  )
}
