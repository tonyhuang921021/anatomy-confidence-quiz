type ChapterSelectProps = {
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
  className?: string;
};

export function ChapterSelect({
  value,
  options,
  onChange,
  className = "min-h-12 rounded-2xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-800 outline-none"
}: ChapterSelectProps) {
  return (
    <select
      aria-label="章節"
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className={className}
    >
      <option value="">全部章節</option>
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}
