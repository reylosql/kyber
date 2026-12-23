import { ROWS, TOOLS } from './compare-rows';
import { useTapNote } from './tap-note';
import { Wordmark } from './wordmark';

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.25 8.5 6.5 11.75 12.75 4.5" />
    </svg>
  );
}

function CrossIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4.25 4.25 11.75 11.75M11.75 4.25 4.25 11.75" />
    </svg>
  );
}

export function CompareTable() {
  const [openNote, toggleNote] = useTapNote('.kh-cmp-mark.has-note');

  return (
    <div className="kh-cmp">
      <div className="kh-cmp-scroll">
        <div className="kh-cmp-stage">
          <div className="kh-cmp-col-frame" aria-hidden="true" />
          <table className="kh-cmp-tbl">
            <colgroup>
              <col className="kh-cmp-col-feature" />
              {TOOLS.map((tool) => (
                <col key={tool.id} className="kh-cmp-col-tool" />
              ))}
            </colgroup>
            <thead>
              <tr>
                <th className="kh-cmp-feature-col" aria-label="Capability" />
                {TOOLS.map((tool) => (
                  <th key={tool.id} scope="col" data-self={tool.self || undefined}>
                    {tool.self ? (
                      <Wordmark className="kh-cmp-wordmark" />
                    ) : tool.lines ? (
                      <>
                        {tool.lines[0]}
                        <br />
                        {tool.lines[1]}
                      </>
                    ) : (
                      tool.name
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {ROWS.map((row) => (
                <tr key={row.label}>
                  <th scope="row" className="kh-cmp-rowhead">
                    {row.label}
                  </th>
                  {TOOLS.map((tool) => {
                    const cell = row.cells[tool.id]!;
                    const ok = cell === true ? true : cell.ok;
                    const note = cell === true ? undefined : cell.note;
                    return (
                      <td key={tool.id} data-self={tool.self || undefined}>
                        {note ? (
                          <button
                            type="button"
                            className={`kh-cmp-mark ${ok ? 'is-ok' : 'is-no'} has-note`}
                            data-open={openNote === `${row.label}:${tool.id}` || undefined}
                            onClick={() => toggleNote(`${row.label}:${tool.id}`)}
                            aria-label={`${tool.name}, ${row.label}: ${ok ? 'Yes' : 'No'}. ${note}`}
                          >
                            {ok ? <CheckIcon /> : <CrossIcon />}
                            <span className="kh-cmp-tip" role="tooltip">
                              {note}
                            </span>
                          </button>
                        ) : (
                          <span
                            role="img"
                            className={`kh-cmp-mark ${ok ? 'is-ok' : 'is-no'}`}
                            aria-label={`${tool.name}, ${row.label}: ${ok ? 'Yes' : 'No'}`}
                          >
                            {ok ? <CheckIcon /> : <CrossIcon />}
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div className="kh-cmp-caption">
        <span className="kh-hover-only">Hover</span>
        <span className="kh-touch-only">Tap</span> any × to see why. Some checkmarks have notes too.
      </div>
    </div>
  );
}
