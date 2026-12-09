// Regression: execute the actual private row producer without constructing the
// OsEngine application, a master, an MCP listener or a live trading bot.
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.Loader;
using System.Text.Json;
using System.Windows.Forms;

internal static class BotTabsInstructionCellProbe
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length != 2 || args[1] is not ("missing" or "corrupt" or "present"))
        {
            Console.Error.WriteLine("Usage: BotTabsInstructionCellProbe <native-engine-directory> <missing|corrupt|present>");
            return 2;
        }

        string native = Path.GetFullPath(args[0]);
        string mode = args[1];
        // Only a self-contained probe output directory may be used for fixture assets.
        // Never create, replace or delete assets in the supplied OsEngine directory.
        string startup = Application.StartupPath;
        if (Path.GetFullPath(startup).TrimEnd(Path.DirectorySeparatorChar)
            .Equals(native.TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Probe must run outside the engine directory.");
        string imagePath = Path.Combine(startup, "Images", "InstructionPosts", "GreenPostCollection.png");
        if (File.Exists(imagePath))
            throw new InvalidOperationException("The probe requires an empty fixture image path.");

        bool createdFile = false;
        try
        {
            if (mode != "missing")
            {
                Directory.CreateDirectory(Path.GetDirectoryName(imagePath)!);
                if (mode == "corrupt")
                    File.WriteAllText(imagePath, "not a valid PNG");
                else
                {
                    using Bitmap fixture = new(30, 24);
                    using (Graphics graphics = Graphics.FromImage(fixture))
                        graphics.Clear(Color.Green);
                    fixture.Save(imagePath, System.Drawing.Imaging.ImageFormat.Png);
                }
                createdFile = true;
            }

            AssemblyLoadContext.Default.Resolving += (_, requested) =>
            {
                string path = Path.Combine(native, requested.Name + ".dll");
                return File.Exists(path) ? AssemblyLoadContext.Default.LoadFromAssemblyPath(path) : null;
            };
            Assembly assembly = AssemblyLoadContext.Default.LoadFromAssemblyPath(Path.Combine(native, "OsEngine.dll"));
            Type painter = assembly.GetType("OsEngine.OsTrader.Gui.BotTabsPainter", true)!;
            object instance = RuntimeHelpers.GetUninitializedObject(painter);
            MethodInfo producer = painter.GetMethod("AddImageToRow", BindingFlags.Instance | BindingFlags.NonPublic)
                ?? throw new InvalidOperationException("Missing actual BotTabsPainter row producer.");

            using DataGridView grid = new();
            grid.AllowUserToAddRows = false;
            grid.RowHeadersVisible = false;
            grid.AutoSizeRowsMode = DataGridViewAutoSizeRowsMode.AllCells;
            grid.Size = new Size(640, 200);

            // Copy the text-column/default-style setup of BotTabsPainter.CreateTable;
            // including its non-image null display style, which causes the failure
            // when a null image is inserted in this text column.
            DataGridViewCellStyle style = new() { WrapMode = DataGridViewTriState.True };
            grid.DefaultCellStyle = style;
            grid.RowsDefaultCellStyle = (DataGridViewCellStyle)style.Clone();
            DataGridViewTextBoxCell template = new() { Style = grid.DefaultCellStyle };
            for (int i = 0; i < 11; i++)
            {
                grid.Columns.Add(new DataGridViewColumn
                {
                    CellTemplate = template,
                    AutoSizeMode = i == 0 ? DataGridViewAutoSizeColumnMode.AllCells : DataGridViewAutoSizeColumnMode.Fill
                });
            }
            List<object> errors = [];
            grid.DataError += (_, e) =>
            {
                errors.Add(new { row = e.RowIndex, column = e.ColumnIndex, context = e.Context.ToString(),
                    exception = e.Exception?.GetType().Name, message = e.Exception?.Message });
                // Capture WinForms' actual callback as the probe result. The application
                // production handler remains unchanged.
                e.ThrowException = false;
            };

            DataGridViewRow emptyRow = new();
            for (int i = 0; i < 11; i++)
                emptyRow.Cells.Add(new DataGridViewTextBoxCell());
            grid.Rows.Add(emptyRow);
            DataGridViewRow addedRow = new();
            addedRow.Cells.Add(new DataGridViewTextBoxCell());
            producer.Invoke(instance, [addedRow]);
            if (addedRow.Cells.Count != 2)
                throw new InvalidOperationException("Producer did not append exactly one cell.");
            for (int i = 2; i < 11; i++)
                addedRow.Cells.Add(new DataGridViewTextBoxCell());
            grid.Rows.Add(addedRow);

            grid.CreateControl();
            grid.AutoResizeRow(1, DataGridViewAutoSizeRowMode.AllCells);
            object? formatted = grid.Rows[1].Cells[1].FormattedValue;
            using Bitmap rendering = new(grid.Width, grid.Height);
            grid.DrawToBitmap(rendering, grid.ClientRectangle);

            DataGridViewCell target = grid.Rows[1].Cells[1];
            bool expectedCell = mode == "present"
                ? target is DataGridViewImageCell && target.Value is Bitmap && formatted is Image
                : target is DataGridViewTextBoxCell && target.Value == null &&
                    (formatted == null || formatted is string text && text.Length == 0);
            bool ok = expectedCell && target.ReadOnly && errors.Count == 0;
            Console.WriteLine(JsonSerializer.Serialize(new
            {
                mode, ok, cell_type = target.GetType().Name,
                raw_type = target.Value?.GetType().Name,
                formatted_type = formatted?.GetType().Name,
                read_only = target.ReadOnly, errors
            }));
            return ok ? 0 : 1;
        }
        finally
        {
            if (createdFile) File.Delete(imagePath);
        }
    }
}
