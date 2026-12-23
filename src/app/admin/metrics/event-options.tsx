/** The activity a headquarters view or report covers: everything, day-to-day work, or one disaster. */
export function EventOptions({ events, name, value }: { events: { id: string; name: string }[]; name: string; value: string }) {
  return (
    <select className="input" name={name} defaultValue={value}>
      <option value="all">All activity</option>
      <option value="none">Day-to-day, outside any disaster</option>
      {events.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
    </select>
  );
}
