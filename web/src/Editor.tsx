import CodeMirror from '@uiw/react-codemirror'
import { javascript } from '@codemirror/lang-javascript'
import { oneDark } from '@codemirror/theme-one-dark'
const ext = [javascript({ jsx: true, typescript: true })]
export default ({ value, onChange }: { value: string; onChange: (v: string) => void }) => <CodeMirror className="cm" value={value} onChange={onChange} extensions={ext} theme={oneDark} height="100%" aria-label="Código de la función" />
