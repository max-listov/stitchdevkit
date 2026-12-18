A process table with no process in it, for parks and sweeps whose subject is not the processes
working in a stand's tree: `procRoot` points here, so a test does not depend on which processes
the machine runs or on whether its account may read them. The processes of a tree are tested
against a table the test writes, and against the machine's `/proc` in the native lane.
