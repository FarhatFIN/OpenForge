import React, { useEffect, useState } from "react"
import type { FileNode } from "../openforge"

function Node(props: {
	node: FileNode
	depth: number
	onOpenFile: (path: string) => void
}): React.JSX.Element {
	const { node, depth, onOpenFile } = props
	const [open, setOpen] = useState(depth < 1)
	const indent = { paddingLeft: `${depth * 14 + 8}px` }

	if (node.type === "dir") {
		return (
			<>
				<div className="tree-item dir" style={indent} onClick={() => setOpen(!open)}>
					{open ? "▾" : "▸"} {node.name}
				</div>
				{open &&
					node.children?.map((child) => (
						<Node key={child.path} node={child} depth={depth + 1} onOpenFile={onOpenFile} />
					))}
			</>
		)
	}
	return (
		<div className="tree-item file" style={indent} onClick={() => onOpenFile(node.path)}>
			{node.name}
		</div>
	)
}

export function FileExplorer(props: {
	hasProject: boolean
	onOpenFile: (path: string) => void
}): React.JSX.Element {
	const [tree, setTree] = useState<FileNode[]>([])

	useEffect(() => {
		if (props.hasProject) void window.openforge.fileTree().then(setTree)
	}, [props.hasProject])

	return (
		<div className="explorer">
			<div className="panel-title">Files</div>
			{!props.hasProject && <div className="chat-empty">No project open.</div>}
			<div className="tree">
				{tree.map((node) => (
					<Node key={node.path} node={node} depth={0} onOpenFile={props.onOpenFile} />
				))}
			</div>
		</div>
	)
}
