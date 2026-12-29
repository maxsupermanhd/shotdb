package geom

// FlagSolid is a behaviour flag of a collision node: its part is charged by the chord.
const FlagSolid = 0x4

// Node is one collision node: for a vehicle, one damage part. Vertices are in
// the unit's native frame (+x forward, +y up, +z right), in metres.
type Node struct {
	Name  string
	Flags uint32 // behaviour flags, see FlagSolid
	Verts [][3]float32
	Tris  [][3]uint32
}
