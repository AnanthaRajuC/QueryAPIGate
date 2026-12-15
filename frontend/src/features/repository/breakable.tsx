import { Fragment } from 'react';

/** A snake_case name that wraps only after an underscore, never mid-word. */
export function breakable(name: string) {
  return name.split('_').map((part, i) => (
    <Fragment key={i}>
      {i > 0 && (
        <>
          _<wbr />
        </>
      )}
      {part}
    </Fragment>
  ));
}
